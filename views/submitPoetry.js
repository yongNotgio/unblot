// Client-side /submit-poem view.
// Renders the exact same markup the server emits from api/submit.js,
// and dynamically updates the hero poem card with the most-viewed poem in real-time.

import { submissionsBodyHtml, updateHeroCardWithPoem } from '../shared/submissionsContent.js';
import { setRouteSeo } from '../seo.js';
import { fetchMostViewedPoem } from '../poems.js';

export async function renderSubmitPoetry(dom) {
  // Preserve any server-rendered hero card until the live query finishes to avoid placeholder flash
  const existingHeroStack = dom.app.querySelector('#hero-poem-stack')?.outerHTML || null;

  dom.app.innerHTML = submissionsBodyHtml();
  if (existingHeroStack) {
    const heroRight = dom.app.querySelector('.submissions-hero-right');
    if (heroRight) heroRight.innerHTML = existingHeroStack;
  }

  setRouteSeo('/submit-poem');
  window.scrollTo(0, 0);

  // Dynamically load the poem with the most views across the entire database
  try {
    const topPoem = await fetchMostViewedPoem();
    if (topPoem) {
      updateHeroCardWithPoem(topPoem);
    }
  } catch (err) {
    console.warn('[renderSubmitPoetry] Failed to fetch most-viewed poem for hero card:', err);
  }
}
