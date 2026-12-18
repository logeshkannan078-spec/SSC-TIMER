/* Local-first completed-session synchronization. No active timer is uploaded. */
(() => {
  'use strict';
  const configKey = 'independent-study-timer-firebase-config-v1';
  const fields = ['apiKey','authDomain','projectId','storageBucket','messagingSenderId','appId','measurementId'];
  const required = ['apiKey','authDomain','projectId','appId'];
  const validConfig = obj => obj && required.every(k => typeof obj[k] === 'string' && obj[k].trim()) &&
    /^[a-z0-9-]+$/.test(obj.projectId) && /^[a-z0-9.-]+$/i.test(obj.authDomain);
  function parseConfig(input) {
    let candidate;
    try { candidate = JSON.parse(input); } catch {
      candidate = {};
      for (const field of fields) {
        const re = new RegExp('(?:^|[\\s,{])["\\\']?' + field + '["\\\']?\\s*:\\s*(["\\\'])([^"\\\'\\r\\n]+)\\1');
        const match = input.match(re);
        if (match) candidate[field] = match[2];
      }
    }
    if (!validConfig(candidate)) throw new Error('Missing or invalid Firebase web configuration.');
    return Object.fromEntries(fields.filter(k => typeof candidate[k] === 'string').map(k=>[k,candidate[k]]));
  }
  function readConfig() {
    if (validConfig(window.STUDY_TIMER_FIREBASE_CONFIG)) return window.STUDY_TIMER_FIREBASE_CONFIG;
    try { const c = JSON.parse(localStorage.getItem(configKey)); return validConfig(c) ? c : null; } catch { return null; }
  }
  let config = readConfig(), auth, db, A, F, user, loading = false, busy = false, retryTimer, changes = 0, rerun = false;
  let status = 'Local save active. Cloud is optional.';
  function metadata() {
    if (!state.cloud || typeof state.cloud !== 'object') state.cloud = {};
    if (!Array.isArray(state.cloud.deleted)) state.cloud.deleted = [];
    return state.cloud;
  }
  function sessionId(x) {
    const signature = JSON.stringify([x.subject,x.ms,x.end]);
    const bytes = new TextEncoder().encode(signature);
    if (bytes.length > 1050) throw new Error('A legacy session has a subject name too long for cloud storage.');
    let raw = ''; for (const b of bytes) raw += String.fromCharCode(b);
    return 's_' + btoa(raw).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  }
  function validSession(x) {
    return x && typeof x.subject === 'string' && x.subject.length > 0 &&
      Number.isFinite(x.ms) && x.ms >= 0 && Number.isFinite(x.end) &&
      Math.abs(x.end) <= 8640000000000000 && (x.start == null || Number.isFinite(x.start));
  }
  function payload(x) {
    if (!validSession(x)) throw new Error('Invalid local session. Export your backup before editing it.');
    return {deleted:false,subject:x.subject,ms:x.ms,end:x.end,start:Number.isFinite(x.start)?x.start:null};
  }
  function deletedSet() { return new Set(metadata().deleted); }
  window.recordCloudDeletion = x => {
    try { const m = metadata(), id = sessionId(x); if (!m.deleted.includes(id)) m.deleted.push(id); }
    catch (e) { setStatus(e.message + ' Local deletion only.'); }
  };
  window.isCloudDeleted = x => {
    try { return metadata().deleted.includes(sessionId(x)); } catch { return false; }
  };
  window.notifyCloudChange = () => {
    changes++;
    if (user && matchesAccount()) {
      setStatus(navigator.onLine ? 'Saved locally. Cloud sync pending…' : 'Saved offline. Cloud sync pending.');
      schedule(700);
    }
  };
  const matchesAccount = () => user && config && metadata().owner === config.projectId + ':' + user.uid;
  function setStatus(message) { status=message; updateUI(); }
  function updateUI() {
    $('cloudStatus').textContent = status;
    $('cloudSetup').hidden = !!config;
    $('cloudConfigReset').hidden = !config || !!metadata().owner || !!user || !!window.STUDY_TIMER_FIREBASE_CONFIG;
    $('cloudSignedOut').hidden = !config || !!user;
    $('cloudSignedIn').hidden = !user;
    $('cloudAccount').textContent = user ? (user.email || 'Signed in') + (matchesAccount()?'':' • not linked to local records') : '';
    $('googleLogin').disabled = loading || !auth;
    $('cloudSyncNow').disabled = busy || !matchesAccount();
    $('cloudPasswordSetup').hidden = !user || !matchesAccount() || !user.email || !!user.providerData?.some(p=>p.providerId==='password');
  }
  function errorMessage(e) {
    const code = e?.code || '';
    if (code === 'auth/unauthorized-domain') return 'Add this site domain to Firebase Authentication → Settings → Authorized domains.';
    if (code === 'auth/operation-not-allowed') return 'Enable this sign-in method in Firebase Authentication.';
    if (code === 'auth/popup-blocked' || code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return 'Google login did not finish. Try Safari, or use your linked app password.';
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password') return 'Email or linked app password is incorrect.';
    if (code === 'auth/requires-recent-login') return 'Sign out, sign in again with Google, then link your password.';
    if (code === 'auth/email-already-in-use' || code === 'auth/credential-already-in-use') return 'This login belongs to another Firebase user. Do not create a second account.';
    if (code.includes('permission-denied')) return 'Firebase blocked cloud access. Publish the supplied Firestore rules.';
    if (code.includes('unavailable') || code.includes('network-request-failed') || !navigator.onLine) return 'Cloud unavailable. Records remain saved locally. Try again when online.';
    return 'Cloud action failed. ' + (e?.message || code || 'Try again.');
  }
  $('saveCloudConfig').onclick = () => {
    try {
      const c = parseConfig($('cloudConfig').value);
      if (c.projectId === 'ssc-daily-track') throw new Error('Use a separate Firebase project, not SSC Daily Track.');
      if (metadata().owner && !metadata().owner.startsWith(c.projectId+':')) throw new Error('This device is already linked to a different project. Keep your existing project.');
      localStorage.setItem(configKey,JSON.stringify(c)); $('cloudConfig').value='';
      config=c; init();
    } catch(e) { setStatus(e.message); }
  };
  $('clearCloudConfig').onclick = () => {
    if (metadata().owner || user) return;
    if (confirm('Remove this Firebase configuration? Your saved study records will remain on this device.')) {
      localStorage.removeItem(configKey); location.reload();
    }
  };
  async function init() {
    if (!config || loading || auth) return;
    if (config.projectId === 'ssc-daily-track') { config=null; localStorage.removeItem(configKey); setStatus('Use a separate Firebase project for the Study Timer.'); return; }
    if (!navigator.onLine) { setStatus('Offline. Timer works locally. Cloud will connect when online.'); return; }
    loading=true; setStatus('Connecting to Firebase…');
    try {
      const base='https://www.gstatic.com/firebasejs/10.14.1/';
      const [App, Auth, Firestore] = await Promise.all([
        import(base+'firebase-app.js'), import(base+'firebase-auth.js'), import(base+'firebase-firestore.js')
      ]);
      A=Auth; F=Firestore;
      const app=App.getApps().find(a=>a.name==='study-timer') || App.initializeApp(config,'study-timer');
      auth=A.getAuth(app); db=F.getFirestore(app);
      // Explicit browser-local persistence. Never store passwords in this app.
      await A.setPersistence(auth,A.browserLocalPersistence);
      A.onAuthStateChanged(auth, handleAuth, e=>setStatus(errorMessage(e)));
      if (location.hostname === config.authDomain) A.getRedirectResult(auth).catch(e=>setStatus(errorMessage(e)));
    } catch(e) { auth=null; setStatus(errorMessage(e)); }
    finally { loading=false; updateUI(); }
  }
  function handleAuth(nextUser) {
    user=nextUser;
    if (!user) { setStatus('Local save active. Sign in to enable cloud backup.'); return; }
    const m=metadata(), owner=config.projectId+':'+user.uid;
    if (m.owner && m.owner!==owner) {
      setStatus('This device is linked to a different account. Sign out and use the original account. Local records were not uploaded.'); return;
    }
    if (!m.owner) {
      if (!confirm('Connect this account? Existing completed sessions on this device will merge with its cloud history.')) {
        A.signOut(auth).catch(e=>setStatus(errorMessage(e))); return;
      }
      m.owner=owner;
      if (!save()) { delete m.owner; setStatus('Local storage unavailable. Cloud sync not enabled.'); return; }
    }
    setStatus('Signed in. Checking cloud history…'); schedule(0);
  }
  $('googleLogin').onclick = async () => {
    if (!auth) return;
    try {
      const provider=new A.GoogleAuthProvider();
      provider.setCustomParameters({prompt:'select_account'});
      // Redirect only where Firebase's auth helper has the same origin.
      if (location.hostname === config.authDomain) await A.signInWithRedirect(auth,provider);
      else await A.signInWithPopup(auth,provider);
    } catch(e) { setStatus(errorMessage(e)); }
  };
  $('cloudPasswordForm').onsubmit = async e => {
    e.preventDefault(); if (!auth) { setStatus('Wait until Firebase connects.'); return; }
    const password=$('cloudPassword').value; $('cloudPassword').value='';
    try { await A.signInWithEmailAndPassword(auth,$('cloudEmail').value.trim(),password); }
    catch(e) { setStatus(errorMessage(e)); }
  };
  $('cloudLinkForm').onsubmit = async e => {
    e.preventDefault(); if (!matchesAccount()) return;
    const password=$('cloudNewPassword').value; $('cloudNewPassword').value='';
    if (password.length<8) return;
    try {
      await A.linkWithCredential(user,A.EmailAuthProvider.credential(user.email,password));
      await user.reload(); setStatus('Password linked to the same account. Use this email and app password on your Home Screen.');
    } catch(e) { setStatus(errorMessage(e)); }
  };
  $('cloudSignOut').onclick = async () => {
    if (!auth) return;
    try { await A.signOut(auth); } catch(e) { setStatus(errorMessage(e)); }
  };
  $('cloudSyncNow').onclick = () => schedule(0);
  function schedule(delay=800) {
    clearTimeout(retryTimer);
    if (busy) { rerun=true; return; }
    retryTimer=setTimeout(sync,delay);
  }
  function applyRemote(docs, uid) {
    if (!matchesAccount() || user.uid!==uid) throw new Error('Account changed during sync.');
    const tombstones=deletedSet();
    for (const [id,d] of docs) if (d.deleted===true) tombstones.add(id);
    const next = new Map();
    for (const x of state.history) {
      const id=sessionId(x);
      if (!tombstones.has(id)) next.set(id,x);
    }
    for (const [id,d] of docs) {
      if (d.deleted===false && !tombstones.has(id) && validSession(d) && sessionId(d)===id && !next.has(id)) {
        next.set(id,{subject:d.subject,ms:d.ms,end:d.end,start:d.start});
      }
    }
    const previousHistory=state.history, previousDeleted=metadata().deleted;
    const nextHistory=[...next.values()].sort((a,b)=>a.end-b.end);
    state.history=nextHistory; metadata().deleted=[...tombstones];
    if (!save()) { state.history=previousHistory; metadata().deleted=previousDeleted; throw new Error('Local storage unavailable; sync paused.'); }
    if (JSON.stringify(nextHistory)!==JSON.stringify(previousHistory)) { render(); history(); }
    return tombstones;
  }
  async function sync() {
    if (!matchesAccount() || busy || !db) return;
    if (!navigator.onLine) { setStatus('Offline. Records saved locally; waiting to sync.'); return; }
    busy=true; rerun=false; const uid=user.uid, started=changes;
    setStatus('Syncing completed sessions…');
    try {
      const col=F.collection(db,'studyTimerUsers',uid,'sessions');
      const snap=await F.getDocsFromServer(col);
      const docs=new Map(snap.docs.map(d=>[d.id,d.data()]));
      const tombstones=applyRemote(docs,uid);
      // Per-record transactions prevent a stale device from resurrecting deleted sessions.
      for (const id of tombstones) {
        if (docs.get(id)?.deleted===true) continue;
        if (!matchesAccount() || user.uid!==uid) throw new Error('Account changed.');
        const ref=F.doc(col,id);
        await F.runTransaction(db,async tx=>{
          const existing=await tx.get(ref);
          if (!existing.exists() || existing.data().deleted!==true) tx.set(ref,{deleted:true});
        });
        docs.set(id,{deleted:true});
      }
      for (const x of [...state.history]) {
        if (!matchesAccount() || user.uid!==uid) throw new Error('Account changed.');
        const id=sessionId(x);
        if (docs.has(id) || deletedSet().has(id)) continue;
        const record=payload(x), ref=F.doc(col,id);
        const server=await F.runTransaction(db,async tx=>{
          const existing=await tx.get(ref);
          if (existing.exists()) return existing.data();
          tx.set(ref,record); return record;
        });
        docs.set(id,server);
      }
      applyRemote(docs,uid);
      if (changes!==started) rerun=true;
      setStatus(rerun?'Saved locally. More changes pending…':'Cloud synced • '+new Date().toLocaleTimeString());
    } catch(e) {
      if (matchesAccount() && user.uid===uid) setStatus(errorMessage(e));
    } finally {
      busy=false; updateUI();
      if (rerun && matchesAccount()) schedule(800);
    }
  }
  window.addEventListener('online',()=>{if(!auth)init();else schedule(0);});
  window.addEventListener('offline',()=>{if(user)setStatus('Offline. Records saved locally; waiting to sync.');});
  window.addEventListener('pageshow',()=>{if(!auth)init();else if(matchesAccount())schedule(0);});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){if(!auth)init();else if(matchesAccount())schedule(300);}});
  setInterval(()=>{if(!document.hidden){if(!auth)init();else if(matchesAccount())schedule(0);}},120000);
  updateUI(); init();
})();
