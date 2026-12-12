/* Keep each energy task addressable from the desktop shell. */
(function (root) {
  'use strict';
  function mount() {
    const doc = root.document;
    const nav = doc.querySelector('.forecast-section-nav');
    if (!nav || nav.dataset.mounted) return;
    nav.dataset.mounted = 'true';
    const element = id => doc.getElementById(id);
    const views = {
      '#forecastOverview': [element('forecastOverview'), element('forecastComparison'), element('periodComparison')],
      '#futureCostPanel': [element('futureCostPanel')],
      '#energyBudgetPanel': [element('energyBudgetPanel')],
      '#sensorLogTitle': [element('sensorLogTitle').closest('section')]
    };
    function show() {
      const hash = Object.hasOwn(views, root.location.hash) ? root.location.hash : '#forecastOverview';
      for (const [key, panels] of Object.entries(views)) {
        for (const panel of panels) panel.hidden = key !== hash;
      }
      for (const link of nav.querySelectorAll('a')) {
        if (link.hash === hash) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
      const content = doc.querySelector('.sensor-content');
      content.scrollTop = 0;
      doc.querySelector('.sensor-main').scrollTop = 0;
    }
    nav.addEventListener('click', event => {
      const link = event.target.closest('a[href^="#"]');
      if (!link || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (root.location.hash !== link.hash) root.history.pushState(root.history.state, '', link.hash);
      show();
    });
    root.addEventListener('hashchange', show);
    root.addEventListener('popstate', show);
    show();
  }
  root.EcoTrackForecastNavigation = {mount};
})(window);
