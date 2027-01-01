import { lazy, Suspense } from 'react';
import { useGameStore } from './store/gameStore';
import { usePeer } from './hooks/usePeer';
import { useBotPlayer } from './hooks/useBotPlayer';
import { Lobby } from './components/Lobby';
import { ErrorBoundary } from './components/ErrorBoundary';

const GameBoard = lazy(() =>
  import('./components/GameBoard').then(({ GameBoard }) => ({ default: GameBoard })),
);

function App() {
  const hasGame = useGameStore((s) => s.gameState !== null);
  const peerActions = usePeer();
  useBotPlayer();

  if (!hasGame) return <Lobby peerActions={peerActions} />;

  // A failed module import can stay cached until the page is reloaded.
  const unavailable = (
    <main className="tapis-surface flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
      <p role="alert">The game board couldn’t open. Check your connection, then reload the lobby.</p>
      <button
        type="button"
        className="btn-brass rounded-xl px-5 py-3"
        onClick={() => {
          peerActions.cancelConnection();
          window.location.reload();
        }}
      >
        Reload lobby
      </button>
    </main>
  );

  return (
    <ErrorBoundary fallback={unavailable}>
      <Suspense fallback={<main role="status" className="tapis-surface grid h-full place-items-center">Loading the table…</main>}>
        <GameBoard onReturnToLobby={peerActions.cancelConnection} />
      </Suspense>
    </ErrorBoundary>
  );
}

export default App;
