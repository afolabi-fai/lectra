// 1. Import the Firebase functions directly from Google's CDN (no npm needed)
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// 2. Your Lectra project's unique Firebase credentials
const firebaseConfig = {
  apiKey: "AIzaSyABOHGUYeTffyPpoNJ5AaCr9YFwr3tdLs4",
  authDomain: "lectra-61eb8.firebaseapp.com",
  projectId: "lectra-61eb8",
  storageBucket: "lectra-61eb8.firebasestorage.app",
  messagingSenderId: "120692717715",
  appId: "1:120692717715:web:87a10e98cc4c4b8c3ab566"
};

// 3. Initialize Firebase and export Auth & Database for your other JS files to use
const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);