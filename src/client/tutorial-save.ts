import type { setupStorage } from './setup-view';
import { readPendingStep, savePendingStep } from './tutorial-view';

type Queue = { userId: string | null; waiting: number | null; sending: boolean };

/**
 * どこまで見たかをサーバーへ送る係。押すたびに投げると届く順が前後するので、途中の番号は 1 件ずつ送り、
 * 届いたと確かめるまで端末に控える。
 */
export function createTutorialSaver(send: (step: number) => Promise<unknown>, storage: ReturnType<typeof setupStorage>) {
  let queue: Queue = { userId: null, waiting: null, sending: false };
  /** 人が替わったら、前の人の待っている番号は捨てる（控えは残るので、その人が次に開いたときに送り直せる）。 */
  function setUser(userId: string | null) {
    if (userId === queue.userId) return;
    queue.waiting = null;
    queue = { userId, waiting: null, sending: false };
  }
  async function drain(mine: Queue, userId: string, first: number) {
    mine.sending = true;
    for (let step: number | null = first; step !== null;) {
      const sent: number = step;
      const arrived: boolean = await send(sent).then(() => true, () => false);
      step = mine.waiting;
      mine.waiting = null;
      if (arrived && step === null && readPendingStep(storage, userId) === sent) savePendingStep(storage, userId, null);
    }
    mine.sending = false;
  }
  return {
    setUser,
    save(userId: string, step: number) {
      setUser(userId);
      // 0（見終わった・飛ばした）は順番を待たない。サーバーは 0 のあとの番号を受けないので、前後しても戻らない。
      if (step === 0) {
        queue.waiting = null;
        savePendingStep(storage, userId, null);
        void send(0).catch(() => { /* 端末の「済み」の印があるので、次に開いたときに送り直す */ });
        return;
      }
      savePendingStep(storage, userId, step);
      if (queue.sending) queue.waiting = step;
      else void drain(queue, userId, step);
    },
  };
}
