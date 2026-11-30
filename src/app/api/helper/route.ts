import { applyHelper } from '@/server/game';
import { body, ensurePid, handle } from '@/server/http';

// a cold puzzle can take several seconds to build on first use
export const maxDuration = 60;

export async function POST(req: Request) {
  return handle(async () => {
    const { helper, day } = await body(req);
    const pid = await ensurePid();
    return { ...(await applyHelper(pid, helper, day)), pid };
  });
}
