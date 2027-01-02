// Window listeners run in the order they were added, and Next's router renders the other page in its own:
// instrumentation-client adds this one before it, so that a page can hold Back and Forward.
let held: ((e: Event) => void) | undefined
export const listenForBack = (win: Window) => win.addEventListener('popstate', e => held?.(e))
export function holdBack(handler: (e: Event) => void) {
  held = handler
  return () => { held = undefined }
}
