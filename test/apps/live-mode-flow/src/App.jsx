import { useEffect, useState } from 'react';
import { initializeApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInWithCustomToken } from 'firebase/auth';
import { connectFirestoreEmulator, doc, getFirestore, onSnapshot, setDoc } from 'firebase/firestore';

const PROJECT = 'demo-live-flow';
const app = initializeApp({
  projectId: PROJECT,
  apiKey: 'demo-live-flow-key',
  appId: '1:1:web:live-flow',
  authDomain: `${PROJECT}.firebaseapp.com`,
});
const auth = getAuth(app);
const db = getFirestore(app);
const backend = new URLSearchParams(location.search).get('backend');
if (backend) {
  const url = new URL(backend);
  connectAuthEmulator(auth, url.origin, { disableWarnings: true });
  connectFirestoreEmulator(db, url.hostname, Number(url.port));
}

function subscribeToLobby(onUpdate, onError) {
  return onSnapshot(
    doc(db, 'rooms/lobby'),
    (snapshot) => {
      if (snapshot.metadata.fromCache) return;
      onUpdate({
        name: snapshot.get('name') ?? '',
        status: snapshot.get('status') ?? '',
      });
    },
    onError,
  );
}

function LobbyBanner({ name, status }) {
  return (
    <section data-component="LobbyBanner">
      <h2 data-testid="lobby-name">{name}</h2>
      <p data-testid="lobby-status">{status}</p>
    </section>
  );
}

function LobbyPanel({ ready }) {
  const [lobby, setLobby] = useState({ name: 'Lobby', status: 'Loading' });
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!ready) return undefined;
    return subscribeToLobby(setLobby, (err) => setError(err?.code ?? String(err)));
  }, [ready]);

  return (
    <main data-component="LobbyPanel">
      <LobbyBanner name={lobby.name} status={lobby.status} />
      <button
        id="update-lobby"
        type="button"
        onClick={() => setDoc(doc(db, 'rooms/lobby'), { name: 'Lobby', status: 'Live v2' })}
      >
        Update lobby
      </button>
      {error ? <p data-testid="lobby-error">{error}</p> : null}
    </main>
  );
}

export function App() {
  const [uid, setUid] = useState(null);

  useEffect(() => {
    let active = true;
    signInWithCustomToken(auth, 'client-1').then((cred) => {
      if (active) setUid(cred.user.uid);
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div data-component="LiveFlowApp">
      <h1>Live Flow</h1>
      <output id="auth-uid">{uid ?? 'signing-in'}</output>
      <LobbyPanel ready={uid !== null} />
    </div>
  );
}
