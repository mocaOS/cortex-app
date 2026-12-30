/** Client runtime, part 7: bootstrap. */

export const CLIENT_INIT = `
  function initInspector() {
    bindScope();
    bindAuthInputs();
    bindStackControls();
    bindSignOut();
    bindGlobalJobBar();
    bindJobsHistory();
    bindQuestions();
    bindTabs();
    bindDialog();
    bindDocuments();
    bindGraphControls();
    bindWorkshopUi();
    bindKeys();
    bindTimeTravelControls();
    bindRecallForm();
    bindCurator();
    bindAudit();
    bindSync();
    bindGovernance();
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
