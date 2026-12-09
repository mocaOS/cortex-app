/** Client runtime, part 7: bootstrap. */

export const CLIENT_INIT = `
  function initInspector() {
    bindScope();
    bindCuratorToken();
    bindCurator();
    bindTabs();
    bindDialog();
    bindGraphControls();
    bindTimeTravelControls();
    bindRecallForm();
    bindAudit();
    bindSync();
    bindIngest();
    bindGraphBuild();
    renderClusterSummary();
    var apiLabel = $('api-base-label');
    if (apiLabel) apiLabel.textContent = apiBase() || 'same origin';
    pingHealth();
    loadScopes();
    activateView('graph');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initInspector);
  } else {
    initInspector();
  }
})();
`;
