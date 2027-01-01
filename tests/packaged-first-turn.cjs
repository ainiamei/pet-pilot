const { createHash } = require('node:crypto');
const { poll } = require('./packaged-workbench.cjs');

function takeAcceptanceLicense(env) {
  const code = env.PETPILOT_ACCEPT_LICENSE?.trim();
  // Never forward the test credential or issuer secrets to an installer, app or tool.
  for (const key of Object.keys(env)) {
    if (
      ['PETPILOT_ACCEPT_LICENSE', 'PETPILOT_LICENSE_PRIVATE_KEY', 'PETPILOT_BYPASS_ACTIVATION'].includes(
        key.toUpperCase()
      )
    ) {
      delete env[key];
    }
  }
  return code;
}

async function activationState(workbench) {
  const available = await workbench.evaluate("typeof window.pilotAPI.getLicenseStatus === 'function'");
  if (!available) return 'legacy';
  const state = await workbench.call('getLicenseStatus');
  if (state?.activated === false) return 'pending';
  if (state?.activated !== true || typeof state.license?.id !== 'string' || !state.license.id) {
    throw new Error('unexpected_license_status');
  }
  return 'active';
}

async function pressEnter(workbench, modifiers = 0) {
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers };
  await workbench.input('dispatchKeyEvent', { ...enter, type: 'rawKeyDown' });
  await workbench.input('dispatchKeyEvent', { ...enter, type: 'keyUp' });
}

// Only these literals may reach the report. Never use page text as a diagnostic.
const waitingStates = new Set([
  'workbench_unmounted',
  'status_checking',
  'status_unavailable',
  'field_missing',
  'field_disabled',
  'field_hidden',
  'focus_failed'
]);

async function waitForActivationField(workbench) {
  let last;
  try {
    await poll(
      async () => {
        last = await workbench.evaluate(`(() => {
          const fields = document.querySelectorAll('#offline-activation-code');
          if (!fields.length) {
            if (!document.querySelector('.wb-shell')) return 'workbench_unmounted';
            if (document.querySelector('[data-activation=checking]')) return 'status_checking';
            if (document.querySelector('.activation-gate #activation-intro[role=alert]')) return 'status_unavailable';
            return 'field_missing';
          }
          if (fields.length !== 1) return 'duplicate';
          const input = fields[0];
          if (input.value) return 'prefilled';
          if (input.disabled || input.readOnly) return 'field_disabled';
          if (!input.getClientRects().length ||
              !input.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return 'field_hidden';
          input.focus();
          return document.activeElement === input ? 'ready' : 'focus_failed';
        })()`);
        if (last === 'duplicate') throw new Error('activation_duplicate_field');
        if (last === 'prefilled') throw new Error('activation_field_prefilled');
        return last === 'ready';
      },
      15000,
      'activation_form_timeout'
    );
  } catch (error) {
    if (error.message !== 'activation_form_timeout' || !waitingStates.has(last)) throw error;
    throw new Error('activation_' + last);
  }
}

async function verifyActivationInput(workbench, code) {
  // Compare the complete value without including the credential in evaluated source.
  const expected = createHash('sha256').update(code).digest('base64');
  await poll(
    async () => {
      const fingerprint = await workbench.evaluate(`(async () => {
        const input = document.getElementById('offline-activation-code');
        if (!input?.value || document.activeElement !== input ||
            !input.form?.querySelector('button[type=submit]:enabled')) return null;
        const value = input.value;
        const bytes = new TextEncoder().encode(value);
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        if (document.activeElement !== input || input.value !== value) return null;
        return btoa(String.fromCharCode(...new Uint8Array(digest)));
      })()`);
      if (fingerprint === null) return false;
      if (fingerprint !== expected) throw new Error('activation_input_mismatch');
      return true;
    },
    5000,
    'activation_input_failed'
  );
}

// The key shortcut calls React directly, without a DOM submit event. The main
// process broadcasts one successful update per activation to the workbench.
async function submitActivation(workbench, code, previous) {
  if (!previous) {
    await workbench.evaluate(`(() => {
      let count = 0;
      const unsubscribe = window.pilotAPI.onLicenseUpdate(status => {
        if (status?.activated === true) count++;
      });
      window.finishActivationProbe = () => {
        delete window.finishActivationProbe;
        unsubscribe();
        return count;
      };
    })()`);
  }
  let receipts;
  try {
    await verifyActivationInput(workbench, code);
    await pressEnter(workbench, process.platform === 'darwin' ? 4 : 2);
    await poll(
      async () => {
        if (await workbench.evaluate("!!document.querySelector('#offline-activation-code')")) {
          if (
            await workbench.evaluate(
              "!!document.querySelector('#offline-activation-code')?.form?.querySelector('[role=alert]')"
            )
          ) {
            throw new Error('acceptance_license_rejected');
          }
          return false;
        }
        return (await activationState(workbench)) === 'active';
      },
      12000,
      'activation_not_confirmed'
    );
  } finally {
    if (!previous) {
      // A disconnected renderer must not hide the original activation failure.
      receipts = await workbench.evaluate('window.finishActivationProbe()').catch(() => undefined);
    }
  }
  if (!previous && receipts !== 1) {
    throw new Error(receipts > 1 ? 'activation_duplicate_receipt' : 'activation_receipt_missing');
  }
}

// Drive the application's normal form. Never print the device ID, code or IPC payload.
async function prepareActivation(workbench, code, { previous = false, expectRetained = false } = {}) {
  const state = await activationState(workbench);
  if (previous && state === 'legacy') return 'legacy';
  if (state === 'legacy') throw new Error('activation_interface_missing');
  if (expectRetained && state !== 'active') throw new Error('activation_lost_on_upgrade');
  if (state === 'active' && !expectRetained) throw new Error('unexpected_activated_profile');
  if (state === 'active') return 'retained';
  if (!code) throw new Error('acceptance_license_required');
  if (!/^PP1\.[\w-]+\.[\w-]+$/.test(code) || code.length > 8192)
    throw new Error('acceptance_license_invalid');
  await waitForActivationField(workbench);
  await workbench.input('insertText', { text: code });
  await submitActivation(workbench, code, previous);
  return 'activated';
}

// Use actual text input and keyboard events. No send IPC shortcut or user clipboard.
async function sendFromComposer(workbench, prompt, mode = 'chat') {
  await workbench.call('openWorkbench', 'tasks');
  await poll(
    () =>
      workbench.evaluate(`(() => {
    const button = document.querySelector('.sidebar-new-chat[aria-label="新聊天"]');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`),
    8000,
    'new_chat_unavailable'
  );
  await poll(
    () =>
      workbench.evaluate(`(() => {
    const editor = document.querySelector('.composer-textarea');
    const mode = document.querySelector('select[aria-label="回复模式"]');
    if (!editor || editor.value || !mode || document.querySelector('.thread-title[aria-current="page"]')) return false;
    mode.value = ${JSON.stringify(mode)};
    if (mode.value !== ${JSON.stringify(mode)}) return false;
    mode.dispatchEvent(new Event('change', { bubbles: true }));
    editor.focus();
    return document.activeElement === editor;
  })()`),
    8000,
    'empty_composer_unavailable'
  );
  await workbench.input('insertText', { text: prompt });
  const expected = JSON.stringify(prompt);
  await poll(
    () =>
      workbench.evaluate(`document.activeElement === document.querySelector('.composer-textarea') &&
    document.activeElement.value === ${expected}`),
    5000,
    'composer_input_failed'
  );
  const lookup = `window.pilotAPI.getInitState().then(({sessions}) => sessions.flatMap(session =>
    session.messages.filter(m => m.role === 'user' && m.content === ${expected}).map(m=>({sessionId:session.id,executionId:m.executionId}))))`;
  // Only submissions from this Enter key count. Identical prompts in previous
  // chats must neither satisfy the receipt nor look like a double submission.
  const previous = await workbench.evaluate(lookup);
  const submissions = async () => {
    const matches = await workbench.evaluate(lookup);
    return matches.filter(
      (item) =>
        !previous.some((old) => old.sessionId === item.sessionId && old.executionId === item.executionId)
    );
  };
  await pressEnter(workbench);
  const receipt = await poll(
    async () => {
      const matches = await submissions();
      if (matches.length > 1) throw new Error('duplicate_chat_submission');
      return matches[0];
    },
    15000,
    'composer_message_not_queued'
  );
  const { sessionId, executionId } = receipt;
  if (
    typeof executionId !== 'string' ||
    !executionId.trim() ||
    typeof sessionId !== 'string' ||
    !sessionId.trim()
  )
    throw new Error('missing_chat_receipt');
  const result = await workbench.awaitTurn(sessionId, { timeoutMs: 30000, executionId });
  const matches = await submissions();
  if (
    previous.some((old) => old.sessionId === sessionId) ||
    matches.length !== 1 ||
    matches[0].sessionId !== sessionId ||
    matches[0].executionId !== executionId
  )
    throw new Error('chat_receipt_mismatch');
  return result;
}

module.exports = { prepareActivation, sendFromComposer, takeAcceptanceLicense };
