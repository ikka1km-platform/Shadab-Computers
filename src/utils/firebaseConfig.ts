import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, signInAnonymously, onAuthStateChanged, type User } from 'firebase/auth';
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  type Firestore,
} from 'firebase/firestore';

export const firebaseConfig = {
  projectId: 'shadab-vyapar-live',
  appId: '1:771007196604:web:fee97f9fcbf7a4ac01cfb9',
  storageBucket: 'shadab-vyapar-live.firebasestorage.app',
  apiKey: 'AIzaSyAlLCnOOYA7bX5BJXYu2BixutrmJLX7KDc',
  authDomain: 'shadab-vyapar-live.firebaseapp.com',
  messagingSenderId: '771007196604',
};

export const firebaseApp = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const firebaseAuth = getAuth(firebaseApp);

let firestoreInstance: Firestore | null = null;

export function getFirebaseDb(): Firestore {
  if (firestoreInstance) return firestoreInstance;
  try {
    firestoreInstance = initializeFirestore(firebaseApp, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    });
  } catch {
    firestoreInstance = getFirestore(firebaseApp);
  }
  return firestoreInstance;
}

let anonAuthPromise: Promise<User> | null = null;

export function ensureFirebaseSignedIn(): Promise<User> {
  if (firebaseAuth.currentUser) {
    return Promise.resolve(firebaseAuth.currentUser);
  }
  if (anonAuthPromise) return anonAuthPromise;

  anonAuthPromise = new Promise<User>((resolve, reject) => {
    const unsub = onAuthStateChanged(
      firebaseAuth,
      async (user) => {
        if (user) {
          unsub();
          resolve(user);
          return;
        }
        try {
          const cred = await signInAnonymously(firebaseAuth);
          unsub();
          resolve(cred.user);
        } catch (err) {
          unsub();
          anonAuthPromise = null;
          reject(err);
        }
      },
      (err) => {
        unsub();
        anonAuthPromise = null;
        reject(err);
      }
    );
  });

  return anonAuthPromise;
}
