import type { Control, ControlBody, Settlement } from "../../src/core/requests/controls.ts";

// A turn's controls fed by hand, as core/requests/controls.ts would hand them to a runner: `post` answers
// with the control's settlement once whoever reads `items` settles it.
export const controlQueue = () => {
  const queue: Control[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  async function* items(): AsyncGenerator<Control> {
    for (;;) {
      const next = queue.shift();
      if (next !== undefined) yield next;
      else if (closed) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  let posted = 0;
  const post = (body: ControlBody): Promise<Settlement> => {
    const id = `c${(posted += 1)}`;
    const done = Promise.withResolvers<Settlement>();
    let settled = false;
    queue.push({
      ...body,
      id,
      settle: (settlement) => {
        if (settled) return Promise.resolve(false);
        settled = true;
        done.resolve(settlement);
        return Promise.resolve(true);
      },
    });
    wake?.();
    return done.promise;
  };
  return {
    items: items(),
    post,
    close: () => {
      closed = true;
      wake?.();
    },
  };
};
