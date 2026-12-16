import { supabase } from './supabase.js';

const SITEKEY = '0x4AAAAAAGx83iUukuPIrXS9';
const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let scriptPromise = null;
let activeChallenge = null;

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (window.turnstile) resolve(window.turnstile);
      else reject(new Error('Turnstile did not initialize.'));
    };
    script.onerror = () => reject(new Error('Turnstile could not be loaded.'));
    document.head.appendChild(script);
  }).catch((error) => {
    scriptPromise = null;
    throw error;
  });

  return scriptPromise;
}

export async function requestTurnstileToken(action) {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(action)) {
    throw new Error('Invalid Turnstile action.');
  }
  if (activeChallenge) {
    throw new Error('A verification challenge is already open.');
  }

  const challenge = new Promise((resolve, reject) => {
    let widgetId = null;
    let settled = false;

    const finish = (token, error = null) => {
      if (settled) return;
      settled = true;
      if (widgetId !== null && window.turnstile) {
        window.turnstile.remove(widgetId);
      }
      overlay.remove();
      if (error) reject(error);
      else resolve(token);
    };

    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'presentation');
    overlay.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:100000',
      'display:flex',
      'align-items:center',
      'justify-content:center',
      'padding:1rem',
      'background:rgba(17,24,39,.72)',
    ].join(';');

    const panel = document.createElement('section');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'turnstile-dialog-title');
    panel.style.cssText = [
      'width:min(100%,26rem)',
      'padding:1.5rem',
      'border-radius:1rem',
      'background:var(--surface,#fff)',
      'color:var(--text-primary,#111827)',
      'box-shadow:0 20px 60px rgba(0,0,0,.3)',
    ].join(';');

    const title = document.createElement('h2');
    title.id = 'turnstile-dialog-title';
    title.textContent = 'Verify to continue';
    title.style.cssText = 'margin:0 0 .5rem;font-size:1.2rem;';

    const description = document.createElement('p');
    description.textContent = 'Complete this quick check to continue with your submission.';
    description.style.cssText = 'margin:0 0 1rem;color:var(--text-secondary,#4b5563);';

    const widget = document.createElement('div');
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.style.cssText = 'min-height:1.25rem;margin:.75rem 0;color:var(--text-secondary,#4b5563);';

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.className = 'action-btn action-btn-secondary';
    cancel.addEventListener('click', () => finish(null));

    panel.append(title, description, widget, status, cancel);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    cancel.focus();

    loadTurnstile().then((turnstile) => {
      if (settled) return;
      widgetId = turnstile.render(widget, {
        sitekey: SITEKEY,
        action,
        callback: (token) => finish(token),
        'error-callback': () => {
          status.textContent = 'Verification failed. Close this check and try again.';
        },
        'expired-callback': () => {
          status.textContent = 'The check expired. Please complete it again.';
          if (widgetId !== null) turnstile.reset(widgetId);
        },
        'timeout-callback': () => {
          status.textContent = 'The check timed out. Please complete it again.';
          if (widgetId !== null) turnstile.reset(widgetId);
        },
      });
    }).catch((error) => finish(null, error));
  });

  activeChallenge = challenge;
  try {
    return await challenge;
  } finally {
    activeChallenge = null;
  }
}

export async function submitTurnstileWrite(action, token, payload) {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const accessToken = data.session?.access_token;
  if (!accessToken) throw new Error('Please sign in again before submitting.');

  const response = await fetch('/api/protected-write', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ action, token, payload }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(result?.error || 'The submission could not be verified.');
  }
  return result?.data;
}
