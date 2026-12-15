/*
 * Google Consent Mode v2 defaults.
 *
 * This file is only loaded when AdSense is configured. It runs before the
 * AdSense tag so ad storage starts denied until the visitor chooses otherwise.
 * The shared site script (site.js) updates consent when the banner is used.
 */
(function () {
  window.dataLayer = window.dataLayer || [];
  window.gtag = function () {
    window.dataLayer.push(arguments);
  };

  var state = 'denied';
  try {
    if (
      localStorage.getItem('fastmediadl:consent') === 'accepted' ||
      localStorage.getItem('tokgrab:consent') === 'accepted'
    ) {
      state = 'granted';
    }
  } catch (error) {
    /* storage may be unavailable */
  }

  window.gtag('consent', 'default', {
    ad_storage: state,
    ad_user_data: state,
    ad_personalization: state,
    analytics_storage: 'denied',
    wait_for_update: 500
  });
  window.gtag('set', 'ads_data_redaction', state === 'denied');
  window.gtag('js', new Date());
})();
