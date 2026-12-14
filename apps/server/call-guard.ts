import { statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Each side publishes its own marker BEFORE examining the other. A new
// invite and a switch cannot both succeed, even on different CPUs. The
// private active marker belongs to this service's systemd runtime directory.
export function callGuard(runtime: string) {
  const active = join(runtime, 'call.active');
  const switching = join(runtime, '..', 'nanfeng-switching');
  const release = () => {
    try { unlinkSync(active); }
    catch { console.error('Call guard cleanup failed.'); }
  };
  return {
    acquire() {
      try { writeFileSync(active, '', { flag: 'wx', mode: 0o600 }); }
      catch { return false; }
      try {
        if (!statSync(switching, { throwIfNoEntry: false })) return true;
      } catch { /* Unknown state: do not start a call. */ }
      release();
      return false;
    },
    release,
  };
}
export type CallGuard = ReturnType<typeof callGuard>;
