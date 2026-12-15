(function () {
  var pricing = document.getElementById('pricing');
  var video = document.querySelector('.corporate-hero-video');

  document.querySelectorAll('.corporate-review').forEach(function (card) {
    var review = card.querySelector('blockquote').textContent.trim();
    card.hidden = !review || /^\[REVIEW[^\]]*\]$/i.test(review);
  });

  if ('IntersectionObserver' in window) {
    var pricingObserver = new IntersectionObserver(function (entries) {
      if (entries[0].isIntersecting) {
        gtag('event', 'pricing_section_viewed');
        pricingObserver.disconnect();
      }
    }, { threshold: 0.1 });
    pricingObserver.observe(pricing);
  } else {
    var pricingSeen = false;
    var checkVisibility = function () {
      var pricingRect = pricing.getBoundingClientRect();
      if (!pricingSeen && pricingRect.top < window.innerHeight && pricingRect.bottom > 0) {
        pricingSeen = true;
        gtag('event', 'pricing_section_viewed');
        window.removeEventListener('scroll', checkVisibility);
        window.removeEventListener('resize', checkVisibility);
      }
    };
    window.addEventListener('scroll', checkVisibility, { passive: true });
    window.addEventListener('resize', checkVisibility);
    checkVisibility();
  }

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    video.removeAttribute('autoplay');
    video.pause();
  }
}());
