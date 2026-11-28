// clickview product site: tabs, tour, lightbox, copy buttons, theme. No dependencies.
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  // Nav border once scrolled
  var nav = $('#nav');
  var onScroll = function () { nav.classList.toggle('scrolled', window.scrollY > 8); };
  window.addEventListener('scroll', onScroll, { passive: true }); onScroll();

  // Theme toggle (remembered per browser)
  $('#theme').addEventListener('click', function () {
    var root = document.documentElement;
    var dark = root.dataset.theme ? root.dataset.theme === 'dark' : !window.matchMedia('(prefers-color-scheme: light)').matches;
    root.dataset.theme = dark ? 'light' : 'dark';
    try { localStorage.setItem('cv-theme', root.dataset.theme); } catch (e) {}
  });

  // Product tour
  var urlFor = { 'Overview': 'overview', 'Running queries': 'queries', 'Explore': 'explore', 'TTL audit': 'ttl',
    'Databases & tables': 'tables', 'Query log': 'querylog', 'SQL console': 'console' };
  $$('.tour-tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      $$('.tour-tab').forEach(function (t) { t.setAttribute('aria-selected', String(t === tab)); });
      var name = tab.querySelector('b').textContent;
      var img = $('#tour-img');
      img.src = tab.dataset.img; img.alt = 'clickview ' + name + ' page';
      $('#tour-src').textContent = tab.dataset.src;
      $('#tour-url').textContent = '127.0.0.1:8090/#/demo/' + (urlFor[name] || '');
    });
  });

  // Install tabs
  $$('.tabs [role=tab]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      $$('.tabs [role=tab]').forEach(function (b) {
        var on = b === btn;
        b.setAttribute('aria-selected', String(on));
        var p = document.getElementById(b.getAttribute('aria-controls'));
        p.hidden = !on; if (on) p.classList.add('in');
      });
    });
  });

  // Copy buttons
  $$('.copy').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var text = document.getElementById(btn.dataset.copy).innerText
        .split('\n').filter(function (l) { return !/^\s*#/.test(l) && !/^✓/.test(l); })
        .map(function (l) { return l.replace(/^\$ /, '').replace(/\s+#.*$/, ''); }).join('\n').trim();
      var done = function () { btn.textContent = 'copied'; btn.classList.add('done');
        setTimeout(function () { btn.textContent = 'copy'; btn.classList.remove('done'); }, 1600); };
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, function () {});
    });
  });

  // Lightbox
  var lb = $('#lightbox');
  var open = function (src, cap) {
    if (!lb.showModal) { window.open(src, '_blank'); return; }
    $('#lb-img').src = src; $('#lb-img').alt = cap; $('#lb-cap').textContent = cap; lb.showModal();
  };
  $('#tour-img').addEventListener('click', function () { open(this.src, this.alt); });
  $$('.thumbs button').forEach(function (b) { b.addEventListener('click', function () { open(b.dataset.full, b.textContent.trim()); }); });
  $('#lb-close').addEventListener('click', function () { lb.close(); });
  lb.addEventListener('click', function (e) { if (e.target === lb) lb.close(); });

  // Reveal on scroll
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } });
    }, { rootMargin: '0px 0px -8% 0px' });
    $$('.reveal').forEach(function (el) { io.observe(el); });
  } else {
    $$('.reveal').forEach(function (el) { el.classList.add('in'); });
  }
})();
