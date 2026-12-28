// Serialized into each renderer. Navigation alone does not guarantee a paint.
// Only the application, recovery view and crash fallback provide the React marker.
export async function waitForPaint(application: boolean) {
  await new Promise<void>((resolve, reject) => {
    const selector = "[data-startup-ready]";
    let painted =
      performance.getEntriesByName("first-contentful-paint", "paint").length >
      0;
    let mounted = !application || !!document.querySelector(selector);
    let paints: PerformanceObserver | undefined;
    let mutations: MutationObserver | undefined;
    function cleanup() {
      clearTimeout(deadline);
      paints?.disconnect();
      mutations?.disconnect();
    }
    function ready() {
      if (!painted || !mounted) return;
      cleanup();
      resolve();
    }
    // Failure deadline only. Never reveal an empty page if the bundle failed.
    const deadline = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          mounted ? "Renderer did not paint" : "Application did not mount",
        ),
      );
    }, 30000);
    if (!painted) {
      paints = new PerformanceObserver((list) => {
        painted = list.getEntriesByName("first-contentful-paint").length > 0;
        ready();
      });
      paints.observe({ type: "paint", buffered: true });
    }
    if (!mounted) {
      mutations = new MutationObserver(() => {
        mounted = !!document.querySelector(selector);
        ready();
      });
      mutations.observe(document.body, {
        subtree: true,
        childList: true,
        attributeFilter: ["data-startup-ready"],
      });
    }
    ready();
  });
  // The first contentful paint may be the skeleton. Allow a paint of the
  // committed layout before fading back to the underlying application.
  if (application)
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
}

export async function fadeStartup() {
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  if (motion.matches || document.hidden) return;
  const surface = document.querySelector(".surface")!;
  const fade = surface.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: 320,
    easing: "ease-in-out",
    fill: "forwards",
  });
  const finish = () => fade.finish();
  motion.addEventListener("change", finish);
  document.addEventListener("visibilitychange", finish);
  try {
    await fade.finished;
  } finally {
    motion.removeEventListener("change", finish);
    document.removeEventListener("visibilitychange", finish);
  }
}
