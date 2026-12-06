// This document runs on the dedicated preview origin before any guest code.
const id = location.hash.slice(1);
const status = document.querySelector("#status");
const parentWindow = window.parent;
try {
  if (parentWindow === window || !/^[0-9a-f-]{36}$/.test(id)) {
    throw new Error("Open this Preview from Syntaxis.");
  }

  const registration = await navigator.serviceWorker.register("/preview-worker.js");
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (!worker) throw new Error("Preview worker is unavailable.");
  if (worker.state !== "activated") {
    await new Promise((resolve, reject) => {
      function onStateChange() {
        if (worker.state === "activated") resolve();
        if (worker.state === "redundant") reject(new Error("The preview worker could not start."));
      }
      worker.addEventListener("statechange", onStateChange);
      onStateChange();
    });
  }
  const handshake = new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(10_000);
    deadline.addEventListener("abort", () =>
      reject(new Error("Syntaxis did not connect to Preview.")),
    );
    addEventListener(
      "message",
      (event) => {
        if (
          event.source === parentWindow &&
          event.origin !== location.origin &&
          event.data?.type === "syntaxis-preview-connect" &&
          event.data.id === id &&
          event.ports.length === 1
        ) {
          resolve(event);
        }
      },
      { signal: deadline },
    );
  });
  // The app verifies the exact origin, frame, and lease ID before sending the port.
  parentWindow.postMessage({ type: "syntaxis-preview-ready", id }, "*");
  const event = await handshake;
  const ack = new MessageChannel();
  const accepted = new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("The preview worker did not respond.")),
      5000,
    );
    ack.port1.onmessage = () => {
      clearTimeout(timeout);
      ack.port1.close();
      resolve();
    };
  });
  worker.postMessage({ type: "connect", id, appOrigin: event.origin }, [event.ports[0], ack.port2]);
  await accepted;
  location.replace(`/?__syntaxis_preview=${id}`);
} catch (error) {
  status.textContent = error.message ?? String(error);
}
