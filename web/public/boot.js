/* Safety net that runs before the app. If the app hasn't started within 12 seconds, or a
   script fails to load, show what happened and a Reload button instead of a blank screen. */
/* The chosen look is set before anything paints, so the app never flashes the other theme */
(function () {
  var theme = 'workstation';
  try { theme = localStorage.getItem('wb.theme') === 'pop' ? 'pop' : 'workstation'; } catch (e) { /* default */ }
  document.documentElement.setAttribute('data-theme', theme);
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'workstation' ? '#e3e1dc' : '#121a4f');
})();
(function () {
  var problems = [];
  window.addEventListener('error', function (event) {
    var target = event.target;
    if (target && target !== window && (target.src || target.href)) problems.push('Could not load ' + (target.src || target.href).replace(location.origin, ''));
    else if (event.message) problems.push(event.message);
  }, true);
  window.addEventListener('unhandledrejection', function (event) {
    if (!window.__wbMounted && event.reason) problems.push(String(event.reason.message || event.reason));
  });
  function show(serverLine) {
    if (window.__wbMounted || document.getElementById('wb-boot-fail')) return;
    var box = document.createElement('div');
    box.id = 'wb-boot-fail';
    box.setAttribute('role', 'alert');
    box.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;justify-content:center;gap:14px;padding:28px;background:#fff6d6;color:#111;font:16px/1.45 -apple-system,system-ui,sans-serif';
    var title = document.createElement('div');
    title.textContent = 'Command Handler didn’t start.';
    title.style.cssText = 'font-size:24px;font-weight:800';
    var why = document.createElement('div');
    why.textContent = serverLine + (problems.length ? ' Details: ' + problems.slice(-2).join(' • ') : '');
    var button = document.createElement('button');
    button.textContent = 'Reload';
    button.style.cssText = 'align-self:flex-start;padding:12px 22px;border-radius:12px;border:3px solid #111;background:#ff3d7f;color:#fff;font-weight:800;font-size:16px';
    button.onclick = function () { location.replace('/?reload=' + Date.now()); };
    box.appendChild(title); box.appendChild(why); box.appendChild(button);
    document.body.appendChild(box);
  }
  setTimeout(function () {
    if (window.__wbMounted) return;
    fetch('/api/v1/auth/session', { cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) { show(r.ok || r.status === 401 ? 'The server is up, but the app didn’t load. Reloading usually fixes this right after an update.' : 'The server answered with an error (' + r.status + '). It may be updating; try again in a few minutes.'); })
      .catch(function () { show('The server didn’t answer. It may be updating or stopped. Check that Tailscale is on and no other VPN is, then try again.'); });
  }, 12000);
})();
