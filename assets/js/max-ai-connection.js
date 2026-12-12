// Connection keys stay in this screen only; never persist or log them.
let viewVersion = 0;
let busy = false;

const element = id => document.getElementById(id);

function setStatus(message) {
  const status = element('max-ai-status');
  if (status) status.textContent = message;
}

function updateButtons() {
  for (const id of ['max-ai-generate', 'max-ai-revoke']) {
    const button = element(id);
    if (button) button.disabled = busy;
  }
}

export function clearMaxAIConnection() {
  viewVersion += 1;
  const input = element('max-ai-key');
  const wrap = element('max-ai-key-wrap');
  if (input) input.value = '';
  if (wrap) wrap.hidden = true;
  setStatus('');
  updateButtons();
}

async function pairMaxAI(revokeAccess) {
  if (busy) return;
  clearMaxAIConnection();
  const version = viewVersion;
  busy = true;
  updateButtons();
  setStatus(revokeAccess ? 'Revoking Max AI access…' : 'Generating connection key…');
  try {
    const client = window._sb;
    if (!client) {
      setStatus('Sign in as the StayOps owner to manage Max AI access.');
      return;
    }
    const { data: auth, error: authError } = await client.auth.getUser();
    if (version !== viewVersion) return;
    if (authError || !auth?.user?.id) {
      setStatus('Sign in as the StayOps owner to manage Max AI access.');
      return;
    }
    const { data, error } = await client.rpc('max_stayops_pair', { revoke_access: revokeAccess });
    if (version !== viewVersion) return;
    if (error) {
      if (['PGRST202', '42883'].includes(error.code)) {
        setStatus('Max AI connections are not enabled yet. Ask your StayOps administrator to finish setup, then try again.');
        return;
      }
      throw error;
    }
    if (revokeAccess) {
      if (data !== 'revoked') throw new Error('Unexpected connection response');
      setStatus('Max AI access revoked. Generate a new key to connect again.');
      return;
    }
    if (typeof data !== 'string' || !/^mx_[A-Za-z0-9_-]{43}$/.test(data)) {
      throw new Error('Unexpected connection response');
    }
    const input = element('max-ai-key');
    const wrap = element('max-ai-key-wrap');
    if (input && wrap) {
      input.value = data;
      wrap.hidden = false;
      setStatus('Copy this key into Max → Connected Apps → StayOps. It cannot be shown again after you leave this screen.');
    }
  } catch (_error) {
    if (version === viewVersion) {
      setStatus(revokeAccess
        ? 'Could not revoke Max AI access. Check your connection and try again.'
        : 'Could not generate a connection key. Check your connection and try again.');
    }
  } finally {
    busy = false;
    updateButtons();
  }
}

async function copyMaxAIConnectionKey() {
  const input = element('max-ai-key');
  const key = input?.value;
  if (!/^mx_[A-Za-z0-9_-]{43}$/.test(key || '')) return;
  const version = viewVersion;
  try {
    await navigator.clipboard.writeText(key);
    if (version !== viewVersion) return;
    clearMaxAIConnection();
    setStatus('Key copied. Paste it into Max → Connected Apps → StayOps → Connection key, then select Connect StayOps.');
  } catch (_error) {
    if (version === viewVersion) {
      input.select();
      setStatus('Copy did not work. Copy the selected key manually before leaving this screen.');
    }
  }
}

export function initMaxAIConnection() {
  window.addEventListener?.('pagehide', clearMaxAIConnection);
  const generate = element('max-ai-generate');
  const revoke = element('max-ai-revoke');
  const copy = element('max-ai-copy');
  if (generate) generate.onclick = () => pairMaxAI(false);
  if (revoke) revoke.onclick = () => pairMaxAI(true);
  if (copy) copy.onclick = copyMaxAIConnectionKey;
  updateButtons();
}
