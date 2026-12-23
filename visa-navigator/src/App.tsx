import { AnimatePresence, motion } from 'motion/react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { Shell } from '@/components/app/Shell';
import { useVault } from '@/state/VaultContext';
import { Home } from '@/views/Home';
import { Unlock } from '@/views/Unlock';
import type { Trip } from '@/store/model';
import { useReminderAlerts } from '@/views/workspace/Notifications';

// Opened less often than Home, so their code is loaded on first use rather than with the first screen.
const NewTrip = lazy(() => import('@/views/NewTrip').then((m) => ({ default: m.NewTrip })));
const Workspace = lazy(() => import('@/views/workspace/Workspace').then((m) => ({ default: m.Workspace })));

// 'save' is where a first-time visitor makes the vault: only once there is an application to keep.
type View = { name: 'home' } | { name: 'new'; destination?: string; draft?: Trip } | { name: 'save'; draft: Trip } | { name: 'trip'; id: string };

export function App() {
  const vault = useVault();
  const [view, setView] = useState<View>({ name: 'home' });
  useReminderAlerts(vault.data, vault.status === 'open');

  // Locking closes whatever was open, so unlocking always starts at home.
  useEffect(() => {
    if (vault.status === 'locked') setView({ name: 'home' });
  }, [vault.status]);

  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [view]);

  const start = (trip: Trip) => {
    vault.addTrip(trip);
    setView({ name: 'trip', id: trip.id });
  };

  return (
    <>
      <div className="aurora" aria-hidden="true" />
      {vault.status === 'loading' ? null : vault.status === 'locked' ? (
        <Unlock />
      ) : view.name === 'save' ? (
        <Unlock onCreated={() => start(view.draft)} onBack={() => setView({ name: 'new', draft: view.draft })} />
      ) : (
        <Shell onHome={() => setView({ name: 'home' })}>
          <AnimatePresence mode="wait">
            <motion.div
              key={view.name === 'trip' ? `trip-${view.id}` : view.name}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.18 }}
            >
              <Suspense fallback={null}>
                {view.name === 'home' && <Home onNew={(destination) => setView({ name: 'new', destination })} onOpen={(id) => setView({ name: 'trip', id })} />}
                {view.name === 'new' && (
                  <NewTrip
                    initialDestination={view.destination}
                    draft={view.draft}
                    onCancel={() => setView({ name: 'home' })}
                    onStart={(draft) => (vault.status === 'open' ? start(draft) : setView({ name: 'save', draft }))}
                  />
                )}
                {view.name === 'trip' && <Workspace tripId={view.id} onBack={() => setView({ name: 'home' })} />}
              </Suspense>
            </motion.div>
          </AnimatePresence>
        </Shell>
      )}
    </>
  );
}
