import { useEffect, useState } from "react";
import type { Backend } from "../backend/api.ts";
import { go } from "../format.ts";

export function Login({ backend, email, onSignOut }: { backend: Backend; email: string | null; onSignOut: () => void }) {
  const [address, setAddress] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState(new URLSearchParams(location.search).get("error") === "expired" ? "That sign-in link has expired or was already used. Ask for a new one." : "");
  useEffect(() => {
    document.title = "Sign in: dramatis";
  }, []);

  if (backend.mode === "hosted") {
    return (
      <main className="page narrow">
        <h1 className="display small">No account needed</h1>
        <p>On this site, your library and audio stay in this browser. To use accounts and listen across devices, run dramatis on your own server.</p>
        <p><a href="/library" onClick={(e) => { e.preventDefault(); go("/library"); }}>Go to your library</a></p>
      </main>
    );
  }
  if (email) {
    return (
      <main className="page narrow">
        <h1 className="display small">Signed in</h1>
        <p>You are signed in as {email}.</p>
        <button type="button" onClick={() => void backend.signOut().then(onSignOut)}>Sign out</button>
      </main>
    );
  }
  return (
    <main className="page narrow">
      <h1 className="display small">Keep your library on every device</h1>
      {sent ? (
        <p role="status">Sign-in link sent to {address}. It works once and expires in 15 minutes. If this server has no mail service, the link is in its terminal.</p>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            setError("");
            void backend.signIn(address).then(() => setSent(true)).catch((err: Error) => setError(err.message));
          }}
        >
          <label htmlFor="email">Email address</label>
          <input id="email" type="email" required autoComplete="email" value={address} onChange={(e) => setAddress(e.target.value)} />
          <button type="submit">Email me a link</button>
          <p className="hint">There is no password. Books you made before signing in stay with you.</p>
        </form>
      )}
      {error && <p className="notice error" role="alert">{error}</p>}
    </main>
  );
}
