/**
 * Scroll a viewport element to the bottom and resolve once the scroll settles.
 * Uses native scroll method Promises when available, with a scrollend + idle fallback.
 */
export function scrollToBottomAsync(
  el: HTMLElement,
  behavior: ScrollBehavior = 'auto',
): { promise: Promise<void>; cancel: () => void } {
  if (behavior !== 'smooth') {
    el.scrollTop = el.scrollHeight;
    return {
      promise: Promise.resolve(),
      cancel: () => {},
    };
  }

  const result = (el.scrollTo as ((options?: ScrollToOptions) => unknown))({
    top: el.scrollHeight,
    behavior: 'smooth',
  });
  if (result instanceof Promise) {
    return {
      promise: result.then(() => undefined, () => undefined),
      cancel: () => {},
    };
  }

  let cleanup: (() => void) | undefined;
  const promise = new Promise<void>(resolve => {
    let timeoutId: number | undefined;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId);
      }
      el.removeEventListener('scrollend', finish);
      el.removeEventListener('scroll', onScroll);
      resolve();
    };

    const onScroll = () => {
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId);
      }
      timeoutId = window.setTimeout(finish, 120);
    };

    cleanup = finish;
    el.addEventListener('scrollend', finish, { once: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    timeoutId = window.setTimeout(finish, 120);
  });

  return {
    promise,
    cancel: () => cleanup?.(),
  };
}
