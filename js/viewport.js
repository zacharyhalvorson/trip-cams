/* iOS Safari can exclude its floating controls from even the large viewport
   and report zero safe-area insets (WebKit 301108). Extend only the camera
   scroll surface; its end clearance keeps the last card above the controls. */
const TripViewport = (() => {
  function bottomExtension({ iphone, standalone, displayHeight, viewportHeight }) {
    if (!iphone || standalone || !Number.isFinite(displayHeight) ||
        !Number.isFinite(viewportHeight) || viewportHeight <= 0) return 0;
    return Math.max(0, displayHeight - viewportHeight);
  }

  function init() {
    if (!/iPhone|iPod/.test(navigator.userAgent) || !CSS.supports('height', '100lvh')) return;
    const standalone = window.matchMedia('(display-mode: standalone)');
    const probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:absolute;top:0;left:0;width:0;height:100lvh;visibility:hidden;pointer-events:none;';
    document.body.appendChild(probe);
    let previous;
    // The document is an app surface. Only its inner lists should restore a
    // scroll position; Safari can otherwise restore an old overscan offset.
    if (window.history && 'scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';
    function anchorPage() {
      // Even a no-op scrollTo can make Safari recompute its toolbar viewport
      // and clip content behind the controls. Correct only an actual offset.
      if (window.scrollY) window.scrollTo?.(0, 0);
    }
    anchorPage();
    function sync() {
      // screen dimensions stay in portrait order on some iOS versions.
      const portrait = window.matchMedia('(orientation: portrait)').matches;
      const dimensions = [window.screen.width, window.screen.height];
      const displayHeight = portrait ? Math.max(...dimensions) : Math.min(...dimensions);
      const extension = bottomExtension({
        iphone: true,
        standalone: standalone.matches || navigator.standalone === true,
        displayHeight,
        viewportHeight: probe.getBoundingClientRect().height,
      });
      if (extension === previous) return;
      previous = extension;
      document.documentElement.style.setProperty('--display-underlap', extension + 'px');
    }
    sync();
    // Safari may settle its large viewport after pageshow/SW activation
    // without changing innerHeight. Observe the probe itself as well.
    if ('ResizeObserver' in window) new ResizeObserver(sync).observe(probe);
    window.addEventListener('resize', sync, { passive: true });
    window.addEventListener('pageshow', () => { anchorPage(); sync(); });
    standalone.addEventListener('change', sync);
  }

  return { init, bottomExtension };
})();
