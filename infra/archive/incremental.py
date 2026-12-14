"""V2 snapshots. Each sealed/ tree is complete. Only ciphertext is shared."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

POINT = re.compile(r'room-[0-9]{14}')
ID = re.compile(r'[0-9a-f]{64}')
STANDARD_MEDIA = re.compile(r'[0-9a-f]{48}\.(jpg|png|webp|webm|m4a|ogg)')
VIDEO = re.compile(r'[0-9a-f]{48}\.mp4')
COVER = re.compile(r'[0-9a-f]{48}\.jpg')
CLIP = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
RESERVE = 2 * 1024**3


def require(condition):
    if not condition:
        raise ValueError('invalid snapshot')


def points(root):
    return sorted(p for p in root.iterdir() if POINT.fullmatch(p.name)
                  and not p.is_symlink() and p.is_dir())


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def stamp(path):
    st = path.lstat()
    require(not path.is_symlink() and path.is_file())
    # ctime changes with link count. Files written by MediaStore are immutable.
    return [st.st_ino, st.st_size, st.st_mtime_ns]


def encode(obj):
    return json.dumps(obj, separators=(',', ':')).encode()


def seal(source, dest, cert):
    size = len(source) if isinstance(source, bytes) else source.stat().st_size
    require(shutil.disk_usage(dest.parent).free > RESERVE + size * 2 + 65536)
    cmd = ['openssl','cms','-encrypt','-binary','-stream','-aes-256-gcm',
           '-outform','DER','-out',dest,'-recip',cert,'-keyopt','rsa_padding_mode:oaep']
    if isinstance(source, bytes):
        subprocess.run(cmd, input=source, check=True)
    else:
        with source.open('rb') as stream:
            subprocess.run(cmd, stdin=stream, check=True)
    with dest.open('rb') as file:
        os.fsync(file.fileno())


def decrypt(source, vault):
    require(source.is_file() and not source.is_symlink())
    return subprocess.run(['openssl','cms','-decrypt','-binary','-inform','DER',
        '-in',source,'-recip',vault/'recipient.pem','-inkey',vault/'recovery.key'],
        stdout=subprocess.PIPE, check=True).stdout


def publish(folder, dest):
    require(not dest.exists())
    folder.rename(dest)
    fd = os.open(dest.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def inventory(lines, expected):
    # Re-read references from the actual manifest. Never enumerate the media
    # directory, which can contain pending uploads or files awaiting deletion.
    ended = declared = legacy = False
    tags = set()
    clips = 0

    def add(key, size, pattern, limit=None):
        require(pattern.fullmatch(key) and key not in expected)
        require(type(size) is int and size > 0 and (limit is None or size <= limit))
        expected[key] = size

    for line in lines:
        require(not ended)
        item = json.loads(line)
        if 'end' in item:
            require(type(item['end']) is int and item['end'] == 1)
            require(declared == bool(tags))
            if tags:
                require(not legacy and type(item.get('videoClips')) is int and
                        type(item.get('videoTags')) is int and
                        item == {'end': 1, 'videoClips': clips, 'videoTags': len(tags)})
            else:
                require(item == {'end': 1})
            ended = True
        elif item.get('requires') == 'video-clips-v1':
            require(not declared and len(item) == 1)
            declared = True
        elif item.get('table') in ('attachments', 'album_photos'):
            for row in item['rows']:
                if row['storage_key'] is not None:
                    add(row['storage_key'], row['bytes'], STANDARD_MEDIA)
        elif item.get('table') == 'messages':
            for row in item['rows']:
                require(('clip_id' in row) == ('clip_data' in row) == ('clip_tag' in row))
                if 'clip_id' not in row:
                    legacy = True
                    continue
                uid, raw, tag = row['clip_id'], row['clip_data'], row['clip_tag']
                if uid is None and raw is None and tag is None:
                    continue
                require(declared and isinstance(tag, str) and ID.fullmatch(tag) and tag not in tags)
                tags.add(tag)
                require(row['origin'] == 'human' and row['body_type'] == 'text'
                        and row['attachment_id'] is None and row['reply_policy'] == 'human-only')
                if row['recalled'] is True and row['body'] == '消息已撤回' and uid is None and raw is None:
                    continue
                require(row['recalled'] is False and row['body'] == '[视频]' and isinstance(uid, str)
                        and CLIP.fullmatch(uid) and hashlib.sha256(uid.encode()).hexdigest() == tag)
                require(isinstance(raw, str) and len(raw) <= 512)
                info = json.loads(raw)
                require(encode(info).decode() == raw and
                        set(info) == {'video', 'cover', 'width', 'height', 'durationMs', 'hasAudio'})
                for edge in (info['width'], info['height']):
                    require(type(edge) is int and 2 <= edge <= 1280 and edge % 2 == 0)
                require(min(info['width'], info['height']) <= 720 and type(info['hasAudio']) is bool)
                require(type(info['durationMs']) is int and 1 <= info['durationMs'] <= 30000)
                for part, pattern, limit in [('video', VIDEO, 12 * 1024**2), ('cover', COVER, 512 * 1024)]:
                    media = info[part]
                    require(set(media) == {'key', 'bytes'})
                    add(media['key'], media['bytes'], pattern, limit)
                clips += 1
        yield line
    require(ended)


def package(source, root, cert, name):
    require(POINT.fullmatch(name))
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    history = points(root)
    last = history[-1] if history else None
    require(not last or name > last.name)
    old = {}
    key = sha(cert)
    if last and (last/'cache.json').is_file():
        old = json.loads((last/'cache.json').read_bytes())
        if old.get('cert') != key:
            old = {}
    cache = {'cert':key, 'media':{}, 'blocks':{}}
    manifest = {'version':2,'name':name,'db':[],'media':{},'hashes':{}}
    reused = new = added = 0
    with tempfile.TemporaryDirectory(dir=root, prefix='.building-') as tmp:
        work = Path(tmp)/name
        sealed = work/'sealed'
        sealed.mkdir(parents=True)
        def block(source_data, digest):
            nonlocal reused, new, added
            if digest in cache['blocks']:
                return cache['blocks'][digest][0]
            previous = old.get('blocks',{}).get(digest)
            if previous and ID.fullmatch(previous[0]):
                prev = last/'sealed'/(previous[0]+'.cms')
                if prev.exists() and stamp(prev)==previous[1]:
                    os.link(prev,sealed/prev.name)
                    cache['blocks'][digest] = previous
                    manifest['hashes'][previous[0]] = digest
                    reused += 1
                    return previous[0]
            part = work/'block.tmp'
            seal(source_data, part, cert)
            code = sha(part)
            path = sealed/(code+'.cms')
            part.rename(path)
            cache['blocks'][digest] = [code,stamp(path)]
            manifest['hashes'][code] = digest
            new += 1
            added += path.stat().st_size
            return code

        # exportRoom emits one dependency-ordered batch (<=128 rows) per line.
        # A changed read receipt or recall only invalidates its own batch.
        expected = {}
        with (source/'room.jsonl').open('rb') as stream:
            for line in inventory(stream, expected):
                data = gzip.compress(line,compresslevel=1,mtime=0)
                manifest['db'].append(block(data,hashlib.sha256(data).hexdigest()))
        for filename, size in expected.items():
            path = source/'media'/filename
            tag = stamp(path)
            require(tag[1]==size)
            prior = old.get('media',{}).get(filename)
            digest = prior[1] if prior and prior[0]==tag else sha(path)
            require(ID.fullmatch(digest))
            cache['media'][filename] = [tag,digest]
            manifest['media'][filename] = block(path,digest)
        seal(encode(manifest),sealed/'index.cms',cert)
        (work/'cache.json').write_bytes(encode(cache))
        publish(work,root/name)
    print(f'{name} media={len(expected)} reused_blocks={reused} new_blocks={new} new_bytes={added}')
    # Every published directory owns a hard link to each block it needs.
    # Legacy full archives, local copies, and release backups are outside root.
    for expired in points(root)[:-28]:
        if (expired/'sealed/index.cms').is_file() and (expired/'cache.json').is_file():
            shutil.rmtree(expired)


def verify(folder, vault, name, previous=None, restore=None, *, existing=False):
    sealed = folder/'sealed'
    manifest = json.loads(decrypt(sealed/'index.cms',vault))
    require(manifest['version']==2 and manifest['name']==name and POINT.fullmatch(name))
    hashes = manifest['hashes']
    ids = set(manifest['db']) | set(manifest['media'].values())
    require(ids == set(hashes) and manifest['db'])
    require({f.name for f in sealed.iterdir()} == {code+'.cms' for code in ids} | {'index.cms'})
    # A valid set of encrypted blocks alone does not prove all the media
    # referenced by the messages made it into the archive. Walk the DB lines
    # in memory. Keep hard-linked media incremental; never persist plaintext.
    def plain(code):
        data = decrypt(sealed/(code+'.cms'),vault)
        require(hashlib.sha256(data).hexdigest()==hashes[code])
        return data

    proofs = {}
    prior_proofs = {}
    legacy_hashes = {}
    reusable = set()
    checked = {}
    prior = {}
    if not restore and previous and (previous/'checked.json').is_file():
        prior = json.loads((previous/'checked.json').read_bytes())
        index = previous/'media-proof-v1.json'
        if index.is_file():
            require(not index.is_symlink())
            prior_proofs = json.loads(index.read_bytes())
            require(isinstance(prior_proofs,dict))
        elif previous != folder:
            # First receipt after upgrading. The old receiver did not bind
            # file names to media digests in its local verification cache.
            legacy = json.loads(decrypt(previous/'sealed/index.cms',vault))
            require(legacy['version']==2 and legacy['name']==previous.name)
            legacy_hashes = {key:legacy['hashes'][ref] for key,ref in legacy['media'].items()}
    fresh = 0
    for code in ids:
        require(ID.fullmatch(code) and ID.fullmatch(hashes[code]))
        path = sealed/(code+'.cms')
        tag = stamp(path)
        # Only reuse a prior successful check for the same hard-linked bytes.
        if restore is not None or not previous or tag!=prior.get(code) or not (previous/'sealed'/path.name).samefile(path):
            require(sha(path)==code)
            fresh += 1
        else:
            reusable.add(code)
        checked[code] = tag
    if restore is None:
        expected = {}
        def lines():
            for code in manifest['db']:
                yield from gzip.decompress(plain(code)).splitlines(keepends=True)
        for _ in inventory(lines(), expected):
            pass
        require(expected.keys() == manifest['media'].keys())
        # A stamp authenticates neither an immutable file name nor the size
        # and digest claimed for it by a different index. Do not cache names,
        # plaintext hashes or lengths in clear text.
        sizes = {}
        for filename,code in manifest['media'].items():
            key = hashlib.sha256(filename.encode()).hexdigest()
            body = hashlib.sha256(encode([filename,hashes[code],expected[filename]])).hexdigest()
            proof = hashlib.sha256(encode([code,body])).hexdigest()
            if filename in legacy_hashes:
                require(legacy_hashes[filename] == hashes[code])
            old = prior_proofs.get(key)
            if old is not None:
                require(isinstance(old,list) and len(old)==2 and old[0]==body)
            if code not in reusable or old != [body,proof]:
                if code not in sizes:
                    sizes[code] = len(plain(code))
                require(sizes[code] == expected[filename])
            proofs[key] = [body,proof]
        if not existing:
            (folder/'media-proof-v1.json').write_bytes(encode(proofs))
            (folder/'checked.json').write_bytes(encode(checked))
        return fresh
    with tempfile.TemporaryDirectory(dir=restore.parent,prefix='.restore-') as tmp:
        stage = Path(tmp)/'data'
        (stage/'media').mkdir(parents=True)
        with (stage/'room.jsonl').open('xb') as out:
            for code in manifest['db']:
                out.write(gzip.decompress(plain(code)))
        expected = {}
        with (stage/'room.jsonl').open('rb') as stream:
            for _ in inventory(stream, expected):
                pass
        require(expected.keys() == manifest['media'].keys())
        for filename,code in manifest['media'].items():
            data = plain(code)
            require(len(data) == expected[filename])
            (stage/'media'/filename).write_bytes(data)
        publish(stage,restore)


def receive(vault, name, checksum, source):
    require(POINT.fullmatch(name) and ID.fullmatch(checksum))
    root = vault/'v2'
    root.mkdir(mode=0o700,exist_ok=True)
    target = root/name
    if target.exists():
        require((target/'checked.json').is_file() and sha(target/'sealed/index.cms')==checksum)
        # An older receiver may have accepted a valid ciphertext index with
        # missing files. Check it without modifying the old verification log.
        verify(target,vault,name,previous=target,existing=True)
        print(name+' inventory verified')
        return
    history = points(root)
    previous = history[-1] if history else None
    require(not previous or previous.name < name)
    require(shutil.disk_usage(vault).free > RESERVE)
    with tempfile.TemporaryDirectory(dir=root,prefix='.receiving-') as tmp:
        work = Path(tmp)/name
        (work/'sealed').mkdir(parents=True)
        cmd = ['rsync','-rt','--omit-dir-times','--no-links','--exclude=*/']
        if previous:
            cmd.append('--link-dest='+str((previous/'sealed').resolve()))
        subprocess.run([*cmd,source+'/',str(work/'sealed')+'/'],check=True,stdout=subprocess.DEVNULL)
        # A changed index can share both length and mtime with its predecessor.
        # Re-fetch only that index without link-dest. Never modify the old hard link.
        if previous and sha(work/'sealed/index.cms')!=checksum:
            clean_cmd=[arg for arg in cmd if not arg.startswith('--link-dest=')]
            subprocess.run([*clean_cmd,'--ignore-times',source+'/index.cms',str(work/'sealed')+'/'],
                           check=True,stdout=subprocess.DEVNULL)
        require(sha(work/'sealed/index.cms')==checksum)
        fresh = verify(work,vault,name,previous)
        publish(work,target)
        print(f'{name} downloaded_blocks={fresh} verified')


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    parser.add_argument('action',choices=['pack','restore'])
    parser.add_argument('args',nargs='+')
    opt=parser.parse_args()
    if opt.action=='pack':
        source,root,cert,name=opt.args
        package(Path(source),Path(root),Path(cert),name)
    else:
        vault,name,dest=opt.args
        require(POINT.fullmatch(name) and not Path(dest).exists())
        verify(Path(vault)/'v2'/name,Path(vault),name,restore=Path(dest))


if __name__=='__main__':
    try:
        main()
    except Exception as exc:
        print('incremental backup failed: '+type(exc).__name__,file=sys.stderr)
        sys.exit(1)
