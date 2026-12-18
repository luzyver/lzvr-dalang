import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { publicApi, tokenStore } from './api.js';
import { Icon, Logo, BusyDots } from './ui.js';
import { loginMessage, loginMethods, startSession } from './session.js';

export async function checkLoginToken(token) {
  // Not api(): a 401 there would rebuild this screen and lose the message below.
  const res = await fetch('/api/projects', { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
  if (!res) throw new Error('Cannot reach the server');
  if (res.ok) return;
  if (res.status === 401 || res.status === 403) throw new Error('Wrong token');
  if (res.status === 429) throw new Error('Too many attempts, wait a minute');
  throw new Error('Could not verify your account. Try again later.');
}

export function Login() {
  const [methods, setMethods] = useState(loginMethods.peek());
  const [step, setStep] = useState(methods && !methods.email ? 'token' : 'email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [token, setToken] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState(loginMessage.value);
  const [busy, setBusy] = useState('');
  const [delivery, setDelivery] = useState(null);
  const [now, setNow] = useState(Date.now);
  const input = useRef(null);
  const address = email.trim();
  const remaining = delivery ? Math.max(0, Math.ceil((delivery.until - now) / 1000)) : 0;
  const wait = delivery?.address === address.toLowerCase() ? remaining : 0;
  const verifying = step === 'code';
  const usingToken = step === 'token';

  // Boot already checked the available methods unless we got here from a signed-in session.
  useEffect(() => {
    if (methods) return;
    let current = true;
    publicApi('/api/auth/status').catch(() => ({ email: true })).then(s => {
      if (!current) return;
      if (!s.email) setStep('token');
      setMethods(s);
    });
    return () => { current = false; };
  }, [methods]);
  useEffect(() => {
    if (!remaining) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [!!remaining]);
  useLayoutEffect(() => {
    // Don't open the soft keyboard on arrival. A requested code is ready for autofill.
    if (verifying || matchMedia('(pointer: fine)').matches) input.current?.focus();
  }, [step, methods]);

  const changeStep = (next) => {
    setError('');
    setCode('');
    setRevealed(false);
    if (next !== 'token') setToken('');
    setStep(next);
  };
  const run = async (action, fn) => {
    if (busy) return;
    setBusy(action);
    setError('');
    try { await fn(); }
    catch (e) {
      setError(e.message);
      if (verifying && action === 'verify') input.current?.select();
    }
    finally { setBusy(''); }
  };
  const sendCode = () => run('send', async () => {
    let cooldown;
    try {
      const result = await publicApi('/api/auth/otp/request', { email: address });
      cooldown = result.cooldown || 60;
    } catch (e) {
      const retry = /wait (\d+)s/.exec(e.message);
      if (!retry) throw e;
      cooldown = Number(retry[1]);
    }
    const time = Date.now();
    setNow(time);
    setDelivery({ address: address.toLowerCase(), until: time + cooldown * 1000 });
    changeStep('code');
    if (verifying) input.current?.focus();
  });
  const submit = (e) => {
    e.preventDefault();
    if (busy) return;
    if (step === 'email') {
      if (wait || e.submitter?.value === 'existing') changeStep('code');
      else sendCode();
      return;
    }
    if (usingToken && !token.trim()) { setError('Enter your access token.'); return; }
    if (verifying && code.length !== 6) return;
    run('verify', async () => {
      if (usingToken) {
        await checkLoginToken(token.trim());
        tokenStore.set(token.trim());
      } else {
        const result = await publicApi('/api/auth/otp/verify', { email: address, code }).catch(err => {
          if (/too many|429/i.test(err.message)) throw new Error('Too many attempts. Wait a minute and try again.');
          if (/wrong or expired/i.test(err.message)) throw new Error('Wrong or expired code. Check the digits or request a new code.');
          throw new Error('Could not verify the code. Check your connection and try again.');
        });
        tokenStore.set(result.token);
      }
      await startSession();
    });
  };

  const field = usingToken ? 'Access token' : verifying ? 'Verification code' : 'Email address';
  const action = busy === 'verify' ? 'Signing in…' : usingToken || verifying ? 'Sign in'
    : busy === 'send' ? 'Sending code…' : wait ? 'Enter code' : 'Send code';
  const edit = (setValue, value) => { setValue(value); setError(''); };
  return html`<main class="sign-in">
    <div class="sign-in-content">
      <div class="sign-in-brand"><${Logo} size=${36} />Dalang</div>
      <section class="sign-in-panel" aria-labelledby="login-title">
        <h1 id="login-title">${verifying ? 'Check your email' : 'Sign in'}</h1>
        ${!methods ? html`<div class="sign-in-loading" aria-busy="true" aria-label="Loading sign-in options"><span/><span/><span/></div>` : html`
          <p class="sign-in-intro">${verifying ? html`Enter the 6-digit code for <strong>${address}</strong>. Codes expire after 5 minutes.`
            : usingToken ? 'Enter your personal access token.' : 'We’ll email you a 6-digit code.'}</p>
          ${methods.email && !verifying && html`<div class="sign-in-methods" role="group" aria-label="Sign-in method">
            ${[['email', 'mail', 'Email'], ['token', 'key-round', 'Access token']].map(([key, icon, label]) => html`
              <button key=${key} type="button" aria-pressed=${step === key} disabled=${!!busy}
                onClick=${() => { if (step !== key) changeStep(key); }}><${Icon} name=${icon} />${label}</button>`)}
          </div>`}
          <form key=${step} class="sign-in-form" onSubmit=${submit}>
            <div class="sign-in-field">
              <div class="sign-in-label">
                <label for=${'login-' + step}>${field}</label>
                ${verifying && html`<button type="button" disabled=${!!busy} onClick=${() => changeStep('email')}>Change email</button>`}
              </div>
              <div class="sign-in-input">
                <input id=${'login-' + step} ref=${input} required readOnly=${!!busy}
                  type=${usingToken ? (revealed ? 'text' : 'password') : verifying ? 'text' : 'email'}
                  inputmode=${usingToken ? 'text' : verifying ? 'numeric' : 'email'}
                  autocomplete=${usingToken ? 'current-password' : verifying ? 'one-time-code' : 'email'}
                  autocapitalize="none" spellcheck="false" maxlength=${step === 'email' ? 254 : undefined}
                  placeholder=${usingToken ? 'Paste your access token' : verifying ? '000000' : 'you@example.com'}
                  value=${usingToken ? token : verifying ? code : email}
                  aria-invalid=${!!error} aria-describedby=${error ? 'login-error' : undefined}
                  onInput=${(e) => {
                    const el = e.currentTarget;
                    if (verifying) el.value = el.value.replace(/\D/g, '').slice(0, 6);
                    edit(usingToken ? setToken : verifying ? setCode : setEmail, el.value);
                  }} />
                ${usingToken && html`<button class="icon-btn" type="button" aria-label=${revealed ? 'Hide token' : 'Show token'}
                  onClick=${() => setRevealed(!revealed)}><${Icon} name=${revealed ? 'eye-off' : 'eye'} /></button>`}
              </div>
              <div id="login-error" role="alert" class="form-error">${error}</div>
            </div>
            <button class="btn primary sign-in-submit" type="submit" disabled=${!!busy || (verifying && code.length !== 6)}>
              ${busy && !(verifying && busy === 'send') && html`<${BusyDots} />`}${action}${!busy && html`<${Icon} name="arrow-up" />`}</button>
            ${verifying ? html`<button class="sign-in-link" type="button" disabled=${!!busy || wait > 0} onClick=${sendCode}>
              ${busy === 'send' ? 'Sending code…' : wait ? 'Resend code in ' + wait + 's' : 'Resend code'}</button>`
              : !usingToken && !wait && html`<button class="sign-in-link" type="submit" value="existing" disabled=${!!busy}>I already have a code</button>`}
          </form>
        `}
      </section>
    </div>
  </main>`;
}
