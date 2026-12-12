// Each mount owns one duplex Dioxus channel. A superseded mount must never
// deliver queued output to, or dispose, the terminal that replaced it.
const sessions = new Map();

export async function runSession(channel, renderer, view = window) {
  const id = await channel.recv();
  sessions.get(id)?.();
  const container = view.document.getElementById(id);
  const coarse = view.matchMedia("(pointer: coarse)").matches;
  const viewport = coarse ? view.visualViewport : null;
  const shell = container?.closest("[data-terminal-shell]");
  const originalMaxHeight = shell?.style.maxHeight;
  let frame = null;
  function fit() {
    if (!viewport || !shell || frame !== null) return;
    frame = view.requestAnimationFrame(() => {
      frame = null;
      const bottom = viewport.offsetTop + viewport.height;
      const available = Math.max(160, Math.floor(bottom - shell.getBoundingClientRect().top));
      shell.style.maxHeight = `${available}px`;
      renderer.action(id, "fit");
    });
  }
  function close() {
    if (sessions.get(id) !== close) return;
    sessions.delete(id);
    viewport?.removeEventListener("resize", fit);
    viewport?.removeEventListener("scroll", fit);
    if (frame !== null) view.cancelAnimationFrame(frame);
    if (viewport && shell) shell.style.maxHeight = originalMaxHeight;
    renderer.dispose(id);
  }
  sessions.set(id, close);
  function emit(kind, detail = {}) {
    if (sessions.get(id) === close) channel.send({ kind, ...detail });
  }
  try {
    renderer.mount(id, emit);
    viewport?.addEventListener("resize", fit);
    viewport?.addEventListener("scroll", fit);
    fit();
    const active = view.document.activeElement;
    if (!coarse && (active === view.document.body || active === container)) {
      container?.querySelector(".xterm-helper-textarea")?.focus({ preventScroll: true });
    }
    while (true) {
      const message = await channel.recv();
      if (sessions.get(id) !== close || message === null) break;
      if (Array.isArray(message)) renderer.write(id, message);
      else renderer.action(id, message);
    }
  } catch (error) {
    emit("error", { message: String(error?.message ?? error) });
  } finally {
    close();
  }
}
