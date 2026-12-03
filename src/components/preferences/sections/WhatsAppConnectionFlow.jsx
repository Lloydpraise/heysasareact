import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, CheckCircle2, LoaderCircle, MessageCircleMore, Plus, Smartphone, X } from 'lucide-react';
import { whatsappFetch } from '../../../services/whatsappApi';
import { useAccount } from '../../../context/useAccount';
import { accountDisplayName, accountStatusLabel, accountStatusTone, formatAccountPhone } from '../../../services/accountsService';
import PhoneMismatchNotice from '../../accounts/PhoneMismatchNotice';
import { friendlyError } from '../../../lib/friendlyError';

const INSTANCE_PREFIX = import.meta.env.VITE_EVOLUTION_INSTANCE_NAME || 'business';
const POLL_INTERVAL = 20000;
const STATE_POLL_INTERVAL = 4000;
const PAIRING_ATTEMPTS = 4;
const PAIRING_RETRY_DELAY = 2500;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getQrImageSource(value) {
  if (!value) return '';
  return value.startsWith('data:image/') ? value : `data:image/png;base64,${value}`;
}

function createInstanceName() {
  const suffix = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : `${Date.now()}${Math.floor(Math.random() * 100000)}`;
  return `${INSTANCE_PREFIX}_${suffix}`;
}

// Evolution wants digits only, country code included, and NO leading zero on
// the local part. People type "0712 345 678" next to a "+254" selector, which
// used to produce 2540712345678 (invalid) so no pairing code was ever issued.
export function buildPairingNumber(countryCode, input) {
  const raw = String(input ?? '').trim();
  const cc = String(countryCode ?? '').replace(/\D/g, '');
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';

  if (raw.startsWith('+')) return digits; // user typed the full international number
  if (digits.startsWith('00')) return digits.replace(/^0+/, ''); // 00254... style
  digits = digits.replace(/^0+/, ''); // drop trunk prefix: 0712... -> 712...
  if (cc && digits.startsWith(cc) && digits.length >= cc.length + 9) return digits; // already has country code
  return `${cc}${digits}`;
}

function formatPairingCode(code) {
  const clean = String(code ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

function readState(data) {
  return String(
    data?.instance?.state
    ?? data?.instance?.connectionStatus
    ?? data?.instance?.connection_status
    ?? data?.state
    ?? data?.connectionStatus
    ?? data?.connection_status
    ?? ''
  ).toLowerCase();
}

const OPEN_STATES = ['open', 'connected', 'ready', 'authenticated'];

// Turns a refused /wa answer into a clear message. A locked-number refusal keeps its details for PhoneMismatchNotice.
function connectionError(data, fallback, actual = '') {
  const code = data?.message || data?.error;
  if (code === 'phone_mismatch') {
    const error = new Error(`This account is locked to ${formatAccountPhone(data.expected)}. Create a new account for that number.`);
    error.mismatch = { code: 'phone_mismatch', expected: data.expected, actual: actual || null };
    return error;
  }
  if (code === 'account_already_connected') return new Error('This account already has a WhatsApp number connected. To connect another number, create a new account.');
  if (code === 'account_required') return new Error('Pick which WhatsApp account to connect first.');
  if (code === 'account_not_allowed') return new Error('You do not have access to that WhatsApp account.');
  return new Error(data?.response?.message?.[0] || code || fallback);
}

// Connects a WhatsApp number to one HeySasa account: `accountId` when given, otherwise the selected account. With
// Business wide selected and several accounts, it asks which account first. A business with no account yet gets its
// first one when the number connects.
export function WhatsAppConnectionFlow({ open, onClose, onConnected, accountId: accountIdProp }) {
  const { accounts, selectedAccountId, isAdmin, openAddAccount, refresh } = useAccount();
  const [pickedAccountId, setPickedAccountId] = useState(null);
  const [mismatch, setMismatch] = useState(null);
  const targetAccountId = accountIdProp || selectedAccountId || pickedAccountId || (accounts.length === 1 ? accounts[0].id : null);
  const targetAccount = accounts.find((account) => account.id === targetAccountId) || null;
  const needsPick = !targetAccountId && accounts.length > 1;
  const targetConnected = targetAccount?.status === 'connected';
  // null = no account header (first account of the business); otherwise act for exactly this account.
  const wa = (path, options = {}) => whatsappFetch(path, { ...options, accountId: targetAccountId || null });
  const pollIntervalRef = useRef(null);
  const receivedChallengeRef = useRef(false);
  const [step, setStep] = useState(1);
  const [method, setMethod] = useState('qr');
  const [countryCode, setCountryCode] = useState('+254');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [qrCode, setQrCode] = useState('');
  const [connectionName, setConnectionName] = useState('');
  const [status, setStatus] = useState('idle');
  const [isLoading, setIsLoading] = useState(false);
  const [formError, setFormError] = useState('');
  const [instanceName, setInstanceName] = useState('');

  const normalizedPhone = useMemo(() => buildPairingNumber(countryCode, phoneNumber), [countryCode, phoneNumber]);

  const stopPolling = () => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  };

  // qrcode:true makes Evolution start a QR session immediately, which leaves the
  // instance in "connecting". A later connect?number= call then just hands back
  // that QR session and never issues a pairing code. So the phone flow must
  // create the instance with qrcode:false and let connect?number= start it.
  const createInstance = async (name, { withQr }) => {
    // The backend creates the instance (and saves it to this business straight away).
    const response = await wa('/instance/create', {
      method: 'POST',
      body: { instanceName: name, qrcode: withQr },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw connectionError(data, 'We could not start the connection. Please try again.');
  };

  const deleteInstanceQuietly = async (name) => {
    if (!name) return;
    try {
      await wa(`/instance/delete/${encodeURIComponent(name)}`, { method: 'DELETE' });
    } catch { /* best effort */ }
  };

  const fetchConnectionState = async (targetInstanceName) => {
    const response = await wa(`/instance/connectionState/${encodeURIComponent(targetInstanceName)}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.message || data?.error || 'Could not read the connection state.');
    return readState(data);
  };

  const markConnected = () => {
    stopPolling();
    // The number is now on the account (or refused if it is locked to another one): reload the account list.
    refresh?.();
    setStatus(receivedChallengeRef.current ? 'success' : 'already-connected');
    setStep(3);
  };

  const fetchConnection = async (phone = '', targetInstanceName) => {
    const query = phone ? `?number=${encodeURIComponent(phone.replace(/\D/g, ''))}` : '';
    const response = await wa(`/instance/connect/${encodeURIComponent(targetInstanceName)}${query}`);
    const data = await response.json().catch(() => ({}));

    if (!response.ok) throw connectionError(data, 'WhatsApp did not answer. Please try again.', phone);
    const qrValue = data.base64 || data.qrcode?.base64 || data.qr_code || data.qrCode;
    const pairingValue = data.pairingCode || data.pairing_code || data.qrcode?.pairingCode;

    if (qrValue && !phone) {
      receivedChallengeRef.current = true;
      setQrCode(getQrImageSource(qrValue));
    }
    if (pairingValue) {
      receivedChallengeRef.current = true;
      setPairingCode(pairingValue);
    }

    if (OPEN_STATES.includes(readState(data))) {
      markConnected();
      return { open: true, pairingValue };
    }

    return { open: false, pairingValue };
  };

  // Ask Evolution for a pairing code, retrying a few times: right after the
  // instance is created the socket is often not ready and the first call
  // returns { count: 0 } with no code.
  const requestPairingCode = async (phone, targetInstanceName) => {
    for (let attempt = 0; attempt < PAIRING_ATTEMPTS; attempt += 1) {
      const result = await fetchConnection(phone, targetInstanceName);
      if (result.open || result.pairingValue) return result;
      await wait(PAIRING_RETRY_DELAY);
    }
    throw new Error('WhatsApp did not return a pairing code. Check the phone number (country code + number, no leading 0) and try again.');
  };

  const startPolling = async (phone = '', targetInstanceName) => {
    stopPolling();
    setIsLoading(true);
    setFormError('');

    try {
      if (phone) {
        // Phone pairing: ask for the code ONCE. Re-requesting it on a timer
        // makes Evolution issue a fresh code and invalidates the one the user
        // is typing into WhatsApp. After that, only watch the connection state.
        await createInstance(targetInstanceName, { withQr: false });
        const first = await requestPairingCode(phone, targetInstanceName);
        setIsLoading(false);
        if (first.open) return;
        pollIntervalRef.current = setInterval(async () => {
          try {
            const state = await fetchConnectionState(targetInstanceName);
            if (OPEN_STATES.includes(state)) markConnected();
          } catch (error) {
            setFormError(friendlyError(error, 'Could not connect to WhatsApp. Please try again.'));
            setStatus('failed');
            setStep(3);
            stopPolling();
          }
        }, STATE_POLL_INTERVAL);
        return;
      }

      await createInstance(targetInstanceName, { withQr: true });
      const { open: isAlreadyConnected } = await fetchConnection('', targetInstanceName);
      setIsLoading(false);
      if (!isAlreadyConnected) {
        pollIntervalRef.current = setInterval(() => {
          fetchConnection('', targetInstanceName).catch((error) => {
            setFormError(friendlyError(error, 'Could not connect to WhatsApp. Please try again.'));
            setStatus('failed');
            setStep(3);
            stopPolling();
          });
        }, POLL_INTERVAL);
      }
    } catch (error) {
      setFormError(friendlyError(error, 'Could not connect to WhatsApp. Please try again.'));
      setMismatch(error.mismatch || null);
      setStatus('failed');
      setStep(3);
      stopPolling();
      setIsLoading(false);
      deleteInstanceQuietly(targetInstanceName);
    }
  };

  const resetFlow = () => {
    stopPolling();
    setStep(1);
    setMethod('qr');
    setCountryCode('+254');
    setPhoneNumber('');
    setPairingCode('');
    setQrCode('');
    receivedChallengeRef.current = false;
    setConnectionName('');
    setStatus('idle');
    setIsLoading(false);
    setFormError('');
    setInstanceName('');
    setMismatch(null);
    setPickedAccountId(null);
  };

  useEffect(() => {
    if (!open && pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }

    return () => {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }
    };
  }, [open]);

  const handleClose = () => {
    resetFlow();
    onClose?.();
  };

  const handleStart = () => {
    if (needsPick) {
      setFormError('Pick which WhatsApp account to connect first.');
      return;
    }
    if (targetConnected) {
      setFormError('This account already has a WhatsApp number connected. To connect another number, create a new account.');
      return;
    }
    if (method === 'number' && targetAccount?.phone_number && normalizedPhone && normalizedPhone !== String(targetAccount.phone_number).replace(/\D/g, '')) {
      setMismatch({ code: 'phone_mismatch', expected: targetAccount.phone_number, actual: normalizedPhone });
      setFormError('');
      return;
    }
    setMismatch(null);
    if (method === 'number' && normalizedPhone.length < 10) {
      setFormError('Enter a valid phone number with country code.');
      return;
    }
    const nextInstanceName = createInstanceName();
    setInstanceName(nextInstanceName);
    setPairingCode('');
    setFormError('');
    receivedChallengeRef.current = false;
    setStep(2);
    startPolling(method === 'number' ? normalizedPhone : '', nextInstanceName);
  };

  // Pairing codes expire. Re-requesting on a live "connecting" instance only
  // returns the old code, so the clean way to get a new one is a fresh instance.
  const handleNewCode = async () => {
    stopPolling();
    const previous = instanceName;
    const nextInstanceName = createInstanceName();
    setInstanceName(nextInstanceName);
    setPairingCode('');
    receivedChallengeRef.current = false;
    await deleteInstanceQuietly(previous);
    startPolling(normalizedPhone, nextInstanceName);
  };

  const handleNameSave = async () => {
    const cleanedName = connectionName.trim() || 'Primary WhatsApp connection';
    setIsLoading(true);
    setFormError('');

    try {
      await onConnected?.({
        id: `inst_${Date.now()}`,
        number: method === 'number' && normalizedPhone ? `+${normalizedPhone}` : null,
        instanceName,
        label: cleanedName,
        active: true,
      });
      onClose?.();
    } catch (error) {
      setFormError(friendlyError(error, 'Could not save this WhatsApp connection.'));
    } finally {
      setIsLoading(false);
    }
  };

  const handleRetry = () => {
    deleteInstanceQuietly(status === 'failed' ? instanceName : '');
    setStatus('idle');
    setStep(1);
    setFormError('');
    setMismatch(null);
    setPairingCode('');
    setQrCode('');
    receivedChallengeRef.current = false;
    setInstanceName('');
  };

  if (!open) return null;

  return (
    <div className="sheet-overlay fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-950/35 p-4 sm:p-6">
      <div className="sheet-panel static w-full max-w-lg max-h-[calc(100vh-2rem)] overflow-y-auto rounded-[1.5rem] border border-white/80 bg-white/95 shadow-2xl shadow-slate-900/15 backdrop-blur-xl sm:max-h-[calc(100vh-3rem)]">
        <div className="flex items-center justify-between border-b border-slate-200/80 px-4 py-3 sm:px-5">
          <div><p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-slate-500">WhatsApp</p><h3 className="mt-1 text-base font-semibold text-slate-800">Connect WhatsApp</h3></div>
          <button type="button" onClick={handleClose} className="flex h-9 w-9 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-500 transition hover:text-slate-800" aria-label="Close connection flow"><X className="h-4 w-4" /></button>
        </div>

        <div className="p-4 sm:p-5">
          {step === 1 && (
            <div className="space-y-5">
              <div className="rounded-2xl border border-[#28A745]/15 bg-[#28A745]/5 p-3 text-sm text-slate-600">Link the WhatsApp number your customers message. Scan a code with your phone, or get a code to type in.</div>
              {needsPick && (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-slate-700">Which account is this number for?</p>
                  {accounts.map((account) => (
                    <button key={account.id} type="button" onClick={() => { setPickedAccountId(account.id); setFormError(''); }} disabled={account.status === 'connected'} className="flex w-full items-center gap-3 rounded-2xl border border-slate-200 bg-white px-3 py-2.5 text-left transition hover:border-[#28A745]/40 disabled:cursor-not-allowed disabled:opacity-50">
                      <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${accountStatusTone(account)}`} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold text-slate-800">{accountDisplayName(account)}</span>
                        <span className="block truncate text-xs text-slate-500">{[formatAccountPhone(account.phone_number), accountStatusLabel(account)].filter(Boolean).join(' · ')}</span>
                      </span>
                    </button>
                  ))}
                  {isAdmin && <button type="button" onClick={() => { handleClose(); openAddAccount(); }} className="flex w-full items-center gap-2 rounded-2xl border border-dashed border-[#28A745]/35 px-3 py-2.5 text-sm font-semibold text-[#28A745] hover:bg-[#28A745]/5"><Plus className="h-4 w-4" />A new number: add a WhatsApp account</button>}
                </div>
              )}
              {targetAccount && (
                <div className="flex items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm">
                  <span className="min-w-0">
                    <span className="block text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">Connecting for</span>
                    <span className="block truncate font-semibold text-slate-800">{accountDisplayName(targetAccount)}</span>
                    {targetAccount.phone_number && <span className="block text-xs text-slate-500">Locked to {formatAccountPhone(targetAccount.phone_number)}. Connect that same number.</span>}
                  </span>
                  {pickedAccountId && !accountIdProp && !selectedAccountId && <button type="button" onClick={() => setPickedAccountId(null)} className="shrink-0 text-xs font-semibold text-[#28A745]">Change</button>}
                </div>
              )}
              {targetConnected && (
                <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                  This account already has a WhatsApp number connected. To connect another number, create a new account.
                  {isAdmin && <button type="button" onClick={() => { handleClose(); openAddAccount(); }} className="mt-2 flex items-center gap-1.5 rounded-xl bg-[#28A745] px-3 py-1.5 text-xs font-semibold text-white"><Plus className="h-3.5 w-3.5" />Add WhatsApp account</button>}
                </div>
              )}
              <PhoneMismatchNotice error={mismatch} />
              <div className="grid grid-cols-2 gap-2 rounded-2xl bg-slate-100 p-1">
                {['qr', 'number'].map((option) => <button key={option} type="button" onClick={() => setMethod(option)} className={`rounded-xl px-3 py-2.5 text-sm font-semibold transition ${method === option ? 'bg-white text-slate-800 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>{option === 'qr' ? 'QR code' : 'Phone number'}</button>)}
              </div>

              {method === 'number' && <div className="space-y-2"><label className="text-sm font-medium text-slate-700">Phone number</label><div className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2.5 focus-within:border-[#28A745] focus-within:bg-white"><select value={countryCode} onChange={(event) => setCountryCode(event.target.value)} className="w-24 bg-transparent text-sm font-medium text-slate-700 outline-none" aria-label="Country code"><option value="+254">+254</option><option value="+1">+1</option><option value="+44">+44</option><option value="+61">+61</option><option value="+971">+971</option><option value="+27">+27</option></select><input type="tel" inputMode="numeric" value={phoneNumber} onChange={(event) => setPhoneNumber(event.target.value)} placeholder="712 345 678" className="w-full bg-transparent text-base text-slate-800 outline-none placeholder:text-slate-400" /></div></div>}
              {formError && <p className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">{formError}</p>}
              <button type="button" onClick={handleStart} disabled={isLoading} className="flex w-full items-center justify-center gap-2 rounded-2xl bg-[#28A745] px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-[#28A745]/20 transition hover:bg-[#1f8d3d] disabled:cursor-not-allowed disabled:opacity-60">{isLoading && <LoaderCircle className="h-4 w-4 animate-spin" />}{isLoading ? 'Starting connection...' : 'Continue'}</button>
              <div className="flex items-center justify-center gap-2 text-xs text-slate-500"><Smartphone className="h-3.5 w-3.5" />Works like WhatsApp Web. Your phone stays connected as usual.</div>
            </div>
          )}

          {step === 2 && <div className="space-y-5"><div className="flex items-center justify-between"><div><p className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500">Step 2</p><h4 className="mt-1 text-lg font-semibold text-slate-800">{method === 'qr' ? 'Scan the QR code' : 'Enter the pairing code'}</h4></div><button type="button" onClick={() => { stopPolling(); setStep(1); }} className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600"><ArrowLeft className="h-3.5 w-3.5" />Back</button></div>{method === 'qr' ? <div className="space-y-4"><div className="mx-auto flex min-h-[252px] w-full max-w-[270px] items-center justify-center rounded-3xl border border-slate-200 bg-slate-50 p-4 shadow-inner shadow-slate-200/60">{qrCode ? <img src={qrCode} alt="WhatsApp QR code" className="h-[220px] w-[220px] rounded-xl bg-white p-2" /> : <div className="flex flex-col items-center gap-3 text-sm text-slate-500"><LoaderCircle className="h-6 w-6 animate-spin text-[#28A745]" />Generating QR code...</div>}</div><p className="rounded-2xl border border-[#28A745]/10 bg-[#28A745]/5 p-3 text-center text-sm text-slate-600">Open WhatsApp on your phone and scan this code. It refreshes automatically every 20 seconds.</p><button type="button" onClick={() => { stopPolling(); setMethod('number'); setStep(1); }} className="w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm font-medium text-slate-700">Connect via phone number instead</button></div> : <div className="space-y-4"><div className="flex min-h-24 items-center justify-center rounded-2xl border border-slate-200 bg-slate-50 p-4 text-center"><div><p className="text-xs font-medium uppercase tracking-[0.18em] text-slate-500">Pairing code</p><strong className="mt-2 block text-3xl tracking-[0.25em] text-[#28A745]">{pairingCode ? formatPairingCode(pairingCode) : <LoaderCircle className="mx-auto h-7 w-7 animate-spin text-[#28A745]" />}</strong><p className="mt-2 text-xs text-slate-500">For +{normalizedPhone}</p></div></div><p className="rounded-2xl border border-[#28A745]/10 bg-[#28A745]/5 p-3 text-center text-sm text-slate-600">On your phone open WhatsApp, go to Linked devices, tap Link a device, then choose Link with phone number instead and enter this code. This screen updates when connected.</p><button type="button" onClick={handleNewCode} disabled={isLoading} className="w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm font-medium text-slate-700 disabled:opacity-60">Code expired? Get a new code</button></div>}{formError && <p className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">{formError}</p>}</div>}

          {step === 3 && status === 'success' && <div className="space-y-5"><div className="flex flex-col items-center text-center"><div className="mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-[#28A745]/10 text-[#28A745]"><CheckCircle2 className="h-8 w-8" /></div><p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#28A745]">Connected</p><h4 className="mt-2 text-xl font-semibold text-slate-800">WhatsApp number ready</h4></div><PhoneMismatchNotice error={targetAccount?.connect_error} /><div className="rounded-2xl border border-slate-200 bg-slate-50 p-3"><label className="mb-2 block text-sm font-medium text-slate-700">Name this connection</label><input type="text" value={connectionName} onChange={(event) => setConnectionName(event.target.value)} placeholder="Support WhatsApp" className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-700 outline-none focus:border-[#28A745]" /></div>{formError && <p className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">{formError}</p>}<button type="button" onClick={handleNameSave} disabled={isLoading} className="flex w-full items-center justify-center gap-2 rounded-2xl bg-[#28A745] px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-[#28A745]/20 transition hover:bg-[#1f8d3d] disabled:cursor-not-allowed disabled:opacity-60">{isLoading && <LoaderCircle className="h-4 w-4 animate-spin" />}{isLoading ? 'Saving connection...' : 'Save connection'}</button></div>}
          {step === 3 && status === 'already-connected' && <div className="space-y-5"><div className="flex flex-col items-center text-center"><div className="mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-amber-100 text-amber-600"><MessageCircleMore className="h-7 w-7" /></div><p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-amber-600">Already connected</p><h4 className="mt-2 text-xl font-semibold text-slate-800">This WhatsApp is already linked</h4></div><p className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">This number was already linked, so there was nothing new to scan.</p><button type="button" onClick={handleRetry} className="w-full rounded-2xl bg-slate-900 px-4 py-3 text-sm font-semibold text-white">Try again</button></div>}
          {step === 3 && status === 'failed' && <div className="space-y-5"><div className="flex flex-col items-center text-center"><div className="mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-red-100 text-red-500"><MessageCircleMore className="h-7 w-7" /></div><h4 className="text-xl font-semibold text-slate-800">Connection unsuccessful</h4></div>{mismatch ? <PhoneMismatchNotice error={mismatch} /> : <p className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{formError}</p>}<button type="button" onClick={handleRetry} className="w-full rounded-2xl bg-slate-900 px-4 py-3 text-sm font-semibold text-white">Retry</button></div>}
        </div>
      </div>
    </div>
  );
}
