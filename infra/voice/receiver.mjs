const hello = Buffer.from('NFVOICE3\n','ascii');
const mimeTypes = [undefined,'audio/webm','audio/mp4','audio/ogg'];
const maxAudio = 8 * 1024 * 1024;
const maxText = 16_000;
const maxJobs = 4096;
const deadlineMs = 12_000;
const maxPendingOutput = 2 * (21 + maxText);
const incoming = {
  ping:{opcode:0x50,length:17},
  header:{opcode:0x56,length:22},
  grant:{opcode:0x47,length:17},
};

function resultFrame(nonce,text) {
  // Match the existing local recognizer and HTTP result contract.
  const valid = typeof text==='string' && text.length<=4000 && text.isWellFormed() &&
    text.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);
  const size = valid ? Buffer.byteLength(text,'utf8') : 0;
  const frame = Buffer.alloc(21 + size);
  frame[0] = size ? 0x54 : 0x45;
  nonce.copy(frame,1);
  frame.writeUInt32BE(size,17);
  if (size) frame.write(text,21,size,'utf8');
  return frame;
}

// One connected byte stream. A fulfilled promise means the connection is over.
export async function receiveVoice(stream,recognize,signal,signAck) {
  return new Promise(resolve=>{
    const header = Buffer.alloc(22);
    const seen = new Set();
    const timers = new Set();
    let phase = 'ping';
    let job;
    let received = 0;
    let stopped = false;

    function stop() {
      if (stopped) return;
      stopped = true;
      signal?.removeEventListener('abort',stop);
      stream.off('data',receive);
      stream.off('end',stop);
      stream.off('finish',stop);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      seen.clear();
      header.fill(0);
      const canceled = job;
      job = undefined;
      canceled?.controller?.abort();
      canceled?.audio?.fill(0);
      if (!stream.destroyed) stream.destroy();
      resolve();
    }

    function closed() {
      stop();
      stream.off('error',stop);
    }

    function write(frame,complete) {
      if (stopped) return;
      if (!stream.writable || stream.writableLength + frame.length > maxPendingOutput) return stop();
      try {
        stream.write(frame,error=>{
          if (error) stop();
          else complete?.();
        });
      } catch { stop(); }
    }

    async function transcribe(active) {
      const {audio,mime,nonce,controller,timer,due} = active;
      let text;
      try { text = await recognize({audio,mime},controller.signal); }
      catch { /* The wire carries a fixed failure frame. */ }
      finally { audio.fill(0); active.audio = undefined; }
      if (stopped || job!==active || controller.signal.aborted) return;
      if (performance.now()>=due) return stop();
      const frame = resultFrame(nonce,text);
      phase = 'ping';
      received = 0;
      job = undefined;
      // A peer can respond as soon as these result bytes reach its read side.
      // The old deadline remains in force until the writable side drains.
      write(frame,()=>{
        clearTimeout(timer);
        timers.delete(timer);
      });
    }

    function ping() {
      const nonce = Buffer.from(header.subarray(1,17));
      const key = nonce.toString('hex');
      if (performance.now()>=job.due || seen.size>=maxJobs || seen.has(key)) return stop();
      seen.add(key);
      const signingNonce = Buffer.alloc(16);
      nonce.copy(signingNonce);
      const signature = signAck(signingNonce);
      if (!Buffer.isBuffer(signature) || signature.length!==64) {
        if (signature instanceof Promise) void signature.catch(()=>undefined);
        return stop();
      }
      if (stopped) return;
      if (performance.now()>=job.due) return stop();
      job.nonce = nonce;
      const ack = Buffer.alloc(81);
      ack[0] = 0x41;
      nonce.copy(ack,1);
      signature.copy(ack,17);
      phase = 'header';
      received = 0;
      write(ack);
    }

    function audioReady() {
      const active = job;
      const ready = Buffer.alloc(17);
      ready[0] = 0x52;
      active.nonce.copy(ready,1);
      phase = 'writing-ready';
      received = 0;
      write(ready,()=>{
        if (stopped || job!==active || phase!=='writing-ready') return;
        if (performance.now()>=active.due) return stop();
        phase = 'grant';
      });
    }

    function receive(chunk) {
      if (stopped) return;
      if (!Buffer.isBuffer(chunk)) return stop();
      let offset = 0;
      try {
        while (offset<chunk.length) {
          if (job && performance.now()>=job.due) return stop();
          if (phase==='ping' && !received && !offset && chunk[0]===0x48){
            write(Buffer.of(0x49));
            offset++;
            continue;
          }
          if (phase==='writing-ready') {
            // Node can drain a synchronous write before invoking its callback.
            if (stream.destroyed || stream.writableLength!==0) return stop();
            phase = 'grant';
          }
          if (phase==='recognizing') return stop();
          if (phase==='audio') {
            const amount = Math.min(job.audio.length-received,chunk.length-offset);
            chunk.copy(job.audio,received,offset,offset+amount);
            offset += amount;
            received += amount;
            if (received!==job.audio.length) return;
            if (offset!==chunk.length) return stop();
            audioReady();
            return;
          }

          const starting = phase==='ping';
          const {opcode,length} = incoming[phase];
          if (!received && chunk[offset]!==opcode) return stop();
          if (starting && !received) {
            const timer = setTimeout(stop,deadlineMs);
            timers.add(timer);
            job = {timer,due:performance.now()+deadlineMs};
          }
          const amount = Math.min(length-received,chunk.length-offset);
          chunk.copy(header,received,offset,offset+amount);
          offset += amount;
          received += amount;
          if (received!==length) return;
          if (starting) {
            if (offset!==chunk.length) return stop();
            ping();
            return;
          }
          if (!job.nonce.equals(header.subarray(1,17))) return stop();
          if (phase==='grant') {
            if (offset!==chunk.length) return stop();
            phase = 'recognizing';
            job.controller = new AbortController();
            void transcribe(job).catch(stop);
            return;
          }
          const mime = mimeTypes[header[17]];
          const size = header.readUInt32BE(18);
          if (!mime || size<1 || size>maxAudio) return stop();
          job.mime = mime;
          job.audio = Buffer.alloc(size);
          phase = 'audio';
          received = 0;
        }
      } catch { stop(); }
    }

    stream.on('error',stop);
    stream.once('close',closed);
    stream.once('end',stop);
    stream.once('finish',stop);
    signal?.addEventListener('abort',stop,{once:true});
    if (stream.closed) return closed();
    if (signal?.aborted || stream.destroyed || stream.readableEnded || typeof signAck!=='function') return stop();
    stream.on('data',receive);
    write(Buffer.from(hello));
  });
}
