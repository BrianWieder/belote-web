import { useEffect, useCallback, useRef } from 'react';
import {
  connectSignaling,
  createRoom as createSignalingRoom,
  joinRoom as joinSignalingRoom,
  rejoinRoom as rejoinSignalingRoom,
  confirmPeerConnected,
  notifyPeerConnected,
  leaveRoom as leaveSignalingRoom,
  isSignalingConnected,
  disconnectSignaling,
  getSocket,
} from '../networking/signaling';
import {
  createPeer,
  isSignalPayload,
  setMessageHandler,
  setStatusHandler,
  sendPeerMessage,
  destroyPeer,
  isPeerConnected,
  canRestartIce,
  restartIce,
} from '../networking/peer';
import { useGameStore } from '../store/gameStore';
import { isValidResumableGameState, loadSavedGame, matchesSaveRevision } from '../store/savedGame';
import type { PeerMessage, SignalPayload } from '../networking/peer';
import type { GameState } from '../game/types';
import { setGameContext } from '../telemetry';
import { confirmGuestOpening } from './openingConfirmation';
import {
  mergeRetry, newestNegotiation, resolveRejoin, RECONNECT_TIMEOUT_MS, SIGNALING_RETRY_DELAY_MS,
  type PendingRetry, type Negotiation,
} from './peerRecovery';

const ICE_RESTART_FALLBACK_MS = 4_500;
const SIGNALING_RECONNECT_TIMEOUT_MS = 8_000;
const PASSIVE_RESTORE_RETRY_DELAY_MS = 2_000;
const MAX_PASSIVE_RESTORE_ATTEMPTS = 10;
const MAX_QUEUED_GUEST_MESSAGES = 64;
const MAX_QUEUED_GUEST_BYTES = 64 * 1024;
const MAX_PENDING_FUTURE_SIGNALS = 64;
const MAX_PENDING_FUTURE_SIGNAL_BYTES = 128 * 1024;
const OPENING_RECOVERY_ERROR = 'Could not recover the opening deal. Retry the connection or go back to the lobby.';

export function usePeer() {
  const setConnectionStatus = useGameStore((s) => s.setConnectionStatus);
  const setConnectionError = useGameStore((s) => s.setConnectionError);
  const setRoomCode = useGameStore((s) => s.setRoomCode);
  const setReconnectToken = useGameStore((s) => s.setReconnectToken);
  const setIsHost = useGameStore((s) => s.setIsHost);
  const setLocalPlayer = useGameStore((s) => s.setLocalPlayer);
  const setPendingResumeState = useGameStore((s) => s.setPendingResumeState);
  const initGame = useGameStore((s) => s.initGame);
  const receiveResumeGame = useGameStore((s) => s.receiveResumeGame);
  const receiveAction = useGameStore((s) => s.receiveAction);
  const receiveRoundReady = useGameStore((s) => s.receiveRoundReady);
  const receiveRematchReady = useGameStore((s) => s.receiveRematchReady);
  const receiveRematchStart = useGameStore((s) => s.receiveRematchStart);
  const sendFullState = useGameStore((s) => s.sendFullState);
  const receiveGameState = useGameStore((s) => s.receiveGameState);
  const receivePlayerInfo = useGameStore((s) => s.receivePlayerInfo);
  const receiveReaction = useGameStore((s) => s.receiveReaction);

  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const iceFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const signalingRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const passiveRestoreRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openingRequestTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryGuestOpeningRef = useRef<((roomCode: string) => boolean) | null>(null);
  const passiveRestoreAttemptsRef = useRef(0);
  const reconnectingRef = useRef(false);
  const reconnectAttemptIdRef = useRef(0);
  const reconnectDeadlineRef = useRef(0);
  const activeRejoinInFlightRef = useRef(false);
  const activeRejoinCallIdRef = useRef(0);
  const pendingRejoinRequestsRef = useRef(0);
  const pendingScheduledRetryRef = useRef<PendingRetry | null>(null);
  const deferredSignalingRetryRef = useRef<(PendingRetry & { attemptId: number }) | null>(null);
  // Incremented only when the session itself ends (new room, join, cancel, unmount),
  // NOT when a reconnect attempt clears upon channel recovery.
  const sessionIdRef = useRef(0);
  // Tracks the latest server renegotiation ID that this client has already started.
  const startedNegotiationIdRef = useRef<number | null>(null);
  // Tracks the negotiation ID associated with the current peer connection (0 for initial setup).
  const activeNegotiationIdRef = useRef<number>(0);
  // Tracks the highest negotiation ID that has actually connected so late rejoin ACKs
  // for an already-completed negotiation can never tear down an open connection.
  const completedNegotiationIdRef = useRef<number | null>(null);
  // Preserves the host's initial resume snapshot until a guest joins and starts playing,
  // so a pre-start peer-join-cancelled can return the host to the lobby without losing it.
  const provisionalInitialResumeRef = useRef<GameState | null>(null);
  // Tracks an in-flight guest initial start confirmation so gameplay messages,
  // peer-reconnected notifications, and newer-negotiation signals are retained and replayed.
  const pendingInitialGuestConfirmRef = useRef(false);
  const queuedGuestMessagesRef = useRef<PeerMessage[]>([]);
  const queuedGuestBytesRef = useRef(0);
  const queuedGuestOverflowedRef = useRef(false);
  const pendingPeerReconnectedRef = useRef<Negotiation | null>(null);
  const confirmationRef = useRef<AbortController | null>(null);
  const pendingFutureSignalsRef = useRef<
    Array<{ signal: SignalPayload; bytes: number; roomCode: string | null }>
  >([]);
  const pendingFutureSignalBytesRef = useRef(0);
  // True while joinGame is awaiting join-room before the initial guest peer is installed,
  // so negotiation-0 offers arriving in the same transport batch as the join ACK are buffered.
  const awaitingInitialJoinPeerRef = useRef(false);
  // Room code currently being joined before store.roomCode is set, used to scope
  // peer-disconnected closures and buffered signals strictly to the target room.
  const pendingJoinRoomCodeRef = useRef<string | null>(null);
  // Retains staged guest opening state and reconnect credentials when reconciliation
  // expires without definitive server rejection, enabling an explicit token-based retry.
  const unconfirmedGuestStartRef = useRef<{
    roomCode: string;
    reconnectToken: string;
    applyInitialState: () => void;
    bufferedMessages: PeerMessage[];
    overflowed: boolean;
  } | null>(null);
  const resumeUnconfirmedStartRef = useRef<
    ((
      saved: {
        roomCode: string;
        reconnectToken: string;
        applyInitialState: () => void;
        bufferedMessages: PeerMessage[];
        overflowed: boolean;
      },
      rejoinResult: {
        role?: 'host' | 'guest';
        peerPresent?: boolean;
        negotiationId?: number;
      },
    ) => void) | null
  >(null);

  const consumePendingFutureSignals = useCallback(
    (negotiationId: number, targetRoomCode?: string | null): SignalPayload[] => {
      const normalizedTargetRoom = targetRoomCode?.trim().toUpperCase() ?? null;
      const matching: SignalPayload[] = [];
      const remaining: Array<{ signal: SignalPayload; bytes: number; roomCode: string | null }> =
        [];
      let remainingBytes = 0;
      for (const entry of pendingFutureSignalsRef.current) {
        if (
          entry.roomCode !== null &&
          normalizedTargetRoom !== null &&
          entry.roomCode !== normalizedTargetRoom
        ) {
          // Drop buffered signals belonging to a different room.
          continue;
        }
        const entryNegId = entry.signal.negotiationId;
        if (entryNegId === negotiationId || (negotiationId === 0 && entryNegId === undefined)) {
          matching.push(entry.signal);
        } else if (entryNegId !== undefined && entryNegId > negotiationId) {
          remaining.push(entry);
          remainingBytes += entry.bytes;
        }
      }
      pendingFutureSignalsRef.current = remaining;
      pendingFutureSignalBytesRef.current = remainingBytes;
      return matching;
    },
    [],
  );

  const openPeer = useCallback((initiator: boolean, roomCode: string) => {
    const negotiationId = activeNegotiationIdRef.current;
    const initialSignals = consumePendingFutureSignals(negotiationId, roomCode);
    void createPeer(initiator, roomCode, {
      negotiationId,
      reconnectToken: useGameStore.getState().reconnectToken,
      ...(initialSignals.length > 0 ? { initialSignals } : {}),
    });
  }, [consumePendingFutureSignals]);

  const clearOpeningRequest = useCallback(() => {
    if (openingRequestTimerRef.current !== null) {
      clearTimeout(openingRequestTimerRef.current);
      openingRequestTimerRef.current = null;
    }
  }, []);

  const clearGuestConfirmationState = useCallback(() => {
    clearOpeningRequest();
    awaitingInitialJoinPeerRef.current = false;
    pendingJoinRoomCodeRef.current = null;
    pendingInitialGuestConfirmRef.current = false;
    queuedGuestMessagesRef.current = [];
    queuedGuestBytesRef.current = 0;
    queuedGuestOverflowedRef.current = false;
    pendingPeerReconnectedRef.current = null;
    pendingFutureSignalsRef.current = [];
    pendingFutureSignalBytesRef.current = 0;
    confirmationRef.current?.abort();
    confirmationRef.current = null;
  }, [clearOpeningRequest]);

  const clearReconnectState = useCallback(() => {
    if (reconnectTimeoutRef.current !== null) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    if (iceFallbackTimerRef.current !== null) {
      clearTimeout(iceFallbackTimerRef.current);
      iceFallbackTimerRef.current = null;
    }
    if (signalingRetryTimerRef.current !== null) {
      clearTimeout(signalingRetryTimerRef.current);
      signalingRetryTimerRef.current = null;
    }
    if (passiveRestoreRetryTimerRef.current !== null) {
      clearTimeout(passiveRestoreRetryTimerRef.current);
      passiveRestoreRetryTimerRef.current = null;
    }
    passiveRestoreAttemptsRef.current = 0;
    reconnectingRef.current = false;
    reconnectDeadlineRef.current = 0;
    reconnectAttemptIdRef.current += 1;
    activeRejoinInFlightRef.current = false;
    activeRejoinCallIdRef.current += 1;
    pendingScheduledRetryRef.current = null;
    deferredSignalingRetryRef.current = null;
  }, []);

  const cancelConnection = useCallback(() => {
    const { roomCode, reconnectToken, isHost } = useGameStore.getState();
    sessionIdRef.current += 1;
    startedNegotiationIdRef.current = null;
    activeNegotiationIdRef.current = 0;
    completedNegotiationIdRef.current = null;
    provisionalInitialResumeRef.current = null;
    pendingRejoinRequestsRef.current = 0;
    unconfirmedGuestStartRef.current = null;
    clearGuestConfirmationState();
    clearReconnectState();
    const credentials =
      roomCode && reconnectToken
        ? { code: roomCode, role: (isHost ? 'host' : 'guest') as 'host' | 'guest', token: reconnectToken }
        : undefined;
    leaveSignalingRoom(credentials, { disconnectAfter: true });
    destroyPeer();
    useGameStore.getState().resetConnection();
  }, [clearGuestConfirmationState, clearReconnectState]);

  useEffect(() => {
    const negotiationProgress = () => ({
      active: activeNegotiationIdRef.current,
      started: startedNegotiationIdRef.current,
      completed: completedNegotiationIdRef.current,
    });

    let pendingHostOpening: { sessionId: number } | null = null;
    let unstartedGuestAttempt: number | null = null;

    const isWaitingForOpening = (store = useGameStore.getState()) =>
      !store.isHost &&
      !store.gameState &&
      store.connectionStatus === 'connecting' &&
      store.connectionError === null &&
      Boolean(store.roomCode && store.reconnectToken) &&
      !pendingInitialGuestConfirmRef.current &&
      unconfirmedGuestStartRef.current === null;

    const failReconnection = (attemptId: number, openingError = OPENING_RECOVERY_ERROR) => {
      if (reconnectAttemptIdRef.current !== attemptId) return;
      clearOpeningRequest();
      clearReconnectState();
      pendingRejoinRequestsRef.current = 0;
      pendingFutureSignalsRef.current = [];
      pendingFutureSignalBytesRef.current = 0;
      startedNegotiationIdRef.current = null;
      destroyPeer();
      if (useGameStore.getState().gameState) {
        setConnectionStatus('disconnected');
      } else {
        // Retry must use join-room to trigger a new offer if the host never
        // reserved the opening. An unknown outcome still needs the seat token.
        setConnectionError(
          unstartedGuestAttempt === attemptId && openingError === OPENING_RECOVERY_ERROR
            ? 'The match did not start. Retry to join the table again.'
            : openingError,
        );
        setConnectionStatus('connecting');
      }
    };

    const ensureReconnectDeadline = (): number => {
      if (reconnectingRef.current && reconnectTimeoutRef.current !== null) {
        return reconnectAttemptIdRef.current;
      }
      reconnectingRef.current = true;
      const attemptId = ++reconnectAttemptIdRef.current;
      reconnectDeadlineRef.current = performance.now() + RECONNECT_TIMEOUT_MS;
      // Before hydration the guest is still on the lobby's joining screen.
      if (useGameStore.getState().gameState) setConnectionStatus('reconnecting');
      reconnectTimeoutRef.current = setTimeout(() => {
        failReconnection(attemptId);
      }, RECONNECT_TIMEOUT_MS);
      return attemptId;
    };

    const startReplacement = (roomCode: string, target: Negotiation) => {
      if (reconnectingRef.current && performance.now() >= reconnectDeadlineRef.current) return;
      if (target.negotiationId !== null) {
        startedNegotiationIdRef.current = target.negotiationId;
        activeNegotiationIdRef.current = target.negotiationId;
      }
      ensureReconnectDeadline();
      openPeer(target.initiator, roomCode);
    };

    const scheduleSignalingRetry = (
      attemptId: number,
      isRetry: boolean,
      failedNegotiationId?: number,
    ) => {
      if (reconnectAttemptIdRef.current !== attemptId || isPeerConnected()) return;
      const remainingMs = reconnectDeadlineRef.current - performance.now();
      if (remainingMs <= 250) {
        // Deadline timer will finish failing reconnection shortly
        return;
      }
      if (signalingRetryTimerRef.current !== null) {
        clearTimeout(signalingRetryTimerRef.current);
      }
      // Never discard a previously armed retry flag or failedNegotiationId for the same
      // negotiation when replacing a retry timer.
      const armedNegotiationId = activeNegotiationIdRef.current;
      const pending = mergeRetry(
        { armedNegotiationId, isRetry, failedNegotiationId },
        pendingScheduledRetryRef.current, deferredSignalingRetryRef.current,
      );
      pendingScheduledRetryRef.current = pending;
      const delay = Math.min(SIGNALING_RETRY_DELAY_MS, Math.max(100, remainingMs - 200));
      signalingRetryTimerRef.current = setTimeout(() => {
        signalingRetryTimerRef.current = null;
        pendingScheduledRetryRef.current = null;
        if (
          reconnectAttemptIdRef.current !== attemptId ||
          activeNegotiationIdRef.current !== armedNegotiationId ||
          isPeerConnected()
        ) {
          return;
        }
        if (activeRejoinInFlightRef.current) {
          // Defer rather than duplicate or drop while a rejoin for this attempt/negotiation is in flight.
          deferredSignalingRetryRef.current = {
            ...mergeRetry(pending, deferredSignalingRetryRef.current),
            attemptId,
          };
          return;
        }
        void escalateToSignalingRejoin(attemptId, pending.isRetry, pending.failedNegotiationId);
      }, delay);
    };

    const escalateToSignalingRejoin = async (
      attemptId: number,
      isRetry = false,
      failedNegotiationId?: number,
    ) => {
      if (reconnectAttemptIdRef.current !== attemptId) return;

      const store = useGameStore.getState();
      const { roomCode, reconnectToken, isHost, gameState } = store;
      if ((!gameState && !isWaitingForOpening(store)) || !roomCode || !reconnectToken) {
        failReconnection(attemptId);
        return;
      }

      const remainingBeforeConnect = reconnectDeadlineRef.current - performance.now();
      if (remainingBeforeConnect <= 0) {
        failReconnection(attemptId);
        return;
      }

      const sessionId = sessionIdRef.current;
      const startingNegotiationId = activeNegotiationIdRef.current;
      const callId = ++activeRejoinCallIdRef.current;
      activeRejoinInFlightRef.current = true;

      try {
        try {
          if (!isSignalingConnected()) {
            await connectSignaling(
              Math.min(SIGNALING_RECONNECT_TIMEOUT_MS, remainingBeforeConnect),
            );
          }
        } catch {
          if (activeNegotiationIdRef.current !== startingNegotiationId) return;
          // Transient signaling failure — keep retrying until the reconnect deadline expires
          scheduleSignalingRetry(attemptId, isRetry, failedNegotiationId);
          return;
        }

        if (
          reconnectAttemptIdRef.current !== attemptId ||
          activeNegotiationIdRef.current !== startingNegotiationId ||
          isPeerConnected()
        ) {
          return;
        }

        const remainingBeforeRejoin = reconnectDeadlineRef.current - performance.now();
        if (remainingBeforeRejoin <= 0) {
          failReconnection(attemptId);
          return;
        }

        let rejoinTracked = false;
        try {
          const role = isHost ? 'host' : 'guest';
          pendingRejoinRequestsRef.current += 1;
          rejoinTracked = true;
          const result = await rejoinSignalingRoom(
            roomCode,
            role,
            reconnectToken,
            Math.min(SIGNALING_RECONNECT_TIMEOUT_MS, remainingBeforeRejoin),
            {
              retry: isRetry,
              ...(failedNegotiationId !== undefined ? { failedNegotiationId } : {}),
            },
          );

          const latest = useGameStore.getState();
          if (
            sessionIdRef.current !== sessionId ||
            (!latest.gameState && !isWaitingForOpening(latest)) ||
            latest.roomCode !== roomCode ||
            latest.connectionStatus === 'disconnected'
          ) {
            return;
          }

          if (!result.success) {
            if (activeNegotiationIdRef.current !== startingNegotiationId) return;
            // Rejoin can race with the opening reservation or initial guest confirmation.
            // Keep retrying within the existing deadline.
            if ((isHost || isWaitingForOpening(latest)) && result.error === 'Game has not started') {
              if (!isHost) unstartedGuestAttempt = attemptId;
              scheduleSignalingRetry(attemptId, true, failedNegotiationId);
              return;
            }
            // Server-side terminal rejection (invalid token, expired/missing room)
            failReconnection(attemptId, result.error);
            return;
          }

          if (unstartedGuestAttempt === attemptId) unstartedGuestAttempt = null;
          const decision = resolveRejoin(
            result, negotiationProgress(), isHost,
            reconnectAttemptIdRef.current === attemptId && !isPeerConnected(),
          );
          if (decision.type === 'retry') {
            scheduleSignalingRetry(attemptId, true, decision.failedNegotiationId);
          } else if (decision.type === 'start') {
            startReplacement(roomCode, decision.target);
          }
        } catch {
          if (activeNegotiationIdRef.current !== startingNegotiationId) return;
          // Transient signaling disconnect or request timeout — mark subsequent
          // attempts as retries so the server can recover a missed guest ACK.
          scheduleSignalingRetry(attemptId, true, failedNegotiationId);
        } finally {
          if (rejoinTracked && sessionIdRef.current === sessionId) {
            pendingRejoinRequestsRef.current = Math.max(0, pendingRejoinRequestsRef.current - 1);
          }
        }
      } finally {
        if (activeRejoinCallIdRef.current === callId) {
          activeRejoinInFlightRef.current = false;
          const deferred = deferredSignalingRetryRef.current;
          if (deferred) {
            deferredSignalingRetryRef.current = null;
            if (
              deferred.attemptId === reconnectAttemptIdRef.current &&
              deferred.armedNegotiationId === activeNegotiationIdRef.current &&
              !isPeerConnected()
            ) {
              void escalateToSignalingRejoin(
                deferred.attemptId,
                deferred.isRetry,
                deferred.failedNegotiationId,
              );
            }
          }
        }
      }
    };

    const startReconnection = () => {
      if (reconnectingRef.current) return;
      if (passiveRestoreRetryTimerRef.current !== null) {
        clearTimeout(passiveRestoreRetryTimerRef.current);
        passiveRestoreRetryTimerRef.current = null;
      }
      passiveRestoreAttemptsRef.current = 0;

      const { roomCode, reconnectToken, isHost } = useGameStore.getState();
      if (!roomCode || !reconnectToken) {
        setConnectionStatus('disconnected');
        return;
      }

      const attemptId = ensureReconnectDeadline();

      if (isSignalingConnected() && canRestartIce()) {
        if (isHost) {
          void restartIce().then((started) => {
            if (
              !started &&
              iceFallbackTimerRef.current !== null &&
              reconnectAttemptIdRef.current === attemptId &&
              !isPeerConnected()
            ) {
              clearTimeout(iceFallbackTimerRef.current);
              iceFallbackTimerRef.current = null;
              void escalateToSignalingRejoin(attemptId, false);
            }
          });
        }

        iceFallbackTimerRef.current = setTimeout(() => {
          iceFallbackTimerRef.current = null;
          if (reconnectAttemptIdRef.current !== attemptId || isPeerConnected()) return;
          void escalateToSignalingRejoin(attemptId, false);
        }, ICE_RESTART_FALLBACK_MS);
      } else {
        void escalateToSignalingRejoin(attemptId, false);
      }
    };

    retryGuestOpeningRef.current = (roomCode) => {
      const store = useGameStore.getState();
      if (
        store.roomCode !== roomCode || store.isHost || store.gameState ||
        store.connectionStatus !== 'connecting' || store.connectionError !== OPENING_RECOVERY_ERROR ||
        !store.reconnectToken
      ) {
        return false;
      }
      setConnectionError(null);
      startReconnection();
      return true;
    };

    const requestMissingOpening = () => {
      clearOpeningRequest();
      const deadline = performance.now() + RECONNECT_TIMEOUT_MS;
      const request = () => {
        openingRequestTimerRef.current = null;
        const store = useGameStore.getState();
        if (!isWaitingForOpening(store) || !isPeerConnected()) return;
        if (performance.now() >= deadline) {
          destroyPeer();
          setConnectionError(OPENING_RECOVERY_ERROR);
          return;
        }
        store.requestResync();
        openingRequestTimerRef.current = setTimeout(request, SIGNALING_RETRY_DELAY_MS);
      };
      openingRequestTimerRef.current = setTimeout(request, SIGNALING_RETRY_DELAY_MS);
    };

    const dispatchGameplayMessage = (msg: PeerMessage) => {
      switch (msg.type) {
        case 'game-action':
          receiveAction(msg.action, msg.seq);
          break;
        case 'round-ready':
          receiveRoundReady(msg.round);
          break;
        case 'rematch-ready':
          receiveRematchReady();
          break;
        case 'rematch-start':
          receiveRematchStart(msg.seed, msg.dealer, msg.options);
          break;
        case 'resync-request':
          sendFullState();
          break;
        case 'game-state':
          receiveGameState(msg.state);
          break;
        case 'player-info':
          receivePlayerInfo(msg.name);
          break;
        case 'reaction':
          receiveReaction(msg.id);
          break;
      }
    };

    resumeUnconfirmedStartRef.current = (saved, rejoinResult) => {
      const retainedReconnect = pendingPeerReconnectedRef.current;
      pendingPeerReconnectedRef.current = null;
      unconfirmedGuestStartRef.current = null;
      saved.applyInitialState();
      if (!saved.overflowed) {
        for (const bufferedMsg of saved.bufferedMessages) {
          dispatchGameplayMessage(bufferedMsg);
        }
      }
      if (!useGameStore.getState().gameState) return;
      setConnectionError(null);
      ensureReconnectDeadline();

      const ackTarget = rejoinResult.peerPresent
        ? {
            negotiationId: rejoinResult.negotiationId ?? null,
            initiator: rejoinResult.role ? rejoinResult.role === 'host' : false,
          }
        : null;
      const target = newestNegotiation(ackTarget, retainedReconnect);
      if (target) startReplacement(saved.roomCode, target);
    };

    const handleGuestInitialState = (applyInitialState: () => void) => {
      const { roomCode, reconnectToken, isHost, gameState } = useGameStore.getState();
      if (isHost || gameState || pendingInitialGuestConfirmRef.current) return;
      clearOpeningRequest();
      const sessionId = sessionIdRef.current;
      unconfirmedGuestStartRef.current = null;
      pendingInitialGuestConfirmRef.current = true;
      queuedGuestMessagesRef.current = [];
      queuedGuestBytesRef.current = 0;
      queuedGuestOverflowedRef.current = false;
      pendingPeerReconnectedRef.current = null;
      pendingFutureSignalsRef.current = [];
      pendingFutureSignalBytesRef.current = 0;

      const isCurrentConfirmation = () => {
        const latest = useGameStore.getState();
        return (
          sessionIdRef.current === sessionId &&
          latest.roomCode === roomCode &&
          !latest.gameState &&
          pendingInitialGuestConfirmRef.current
        );
      };

      const finalizeConfirmed = (
        rejoinPromotion?: Negotiation,
      ) => {
        // Never mutate guest confirmation state if a newer session owns it.
        if (!isCurrentConfirmation()) return;

        pendingInitialGuestConfirmRef.current = false;
        const buffered = queuedGuestMessagesRef.current.splice(0);
        const didOverflow = queuedGuestOverflowedRef.current;
        queuedGuestBytesRef.current = 0;
        queuedGuestOverflowedRef.current = false;
        const retainedReconnect = pendingPeerReconnectedRef.current;
        pendingPeerReconnectedRef.current = null;

        applyInitialState();
        if (!didOverflow) {
          for (const bufferedMsg of buffered) {
            dispatchGameplayMessage(bufferedMsg);
          }
        }

        if (!useGameStore.getState().gameState) {
          return;
        }

        // Start the matching peer if either the passive probe promoted a new negotiation
        // OR a peer-reconnected notification arrived while guest confirmation was pending.
        const target = newestNegotiation(rejoinPromotion ?? null, retainedReconnect);
        if (target && roomCode) {
          setConnectionError(null);
          startReplacement(roomCode, target);
          return;
        }

        if (isPeerConnected()) {
          setConnectionError(null);
          setConnectionStatus('connected');
          useGameStore.getState().sendPlayerInfo();
          if (didOverflow) {
            // Queue hit memory/count cap while waiting for confirmation: request an
            // authoritative full-state resync instead of silently dropping ordered actions.
            useGameStore.getState().requestResync();
          }
        } else {
          // Server committed the match, but the peer channel closed while awaiting ACK:
          // retain opening state and enter active-game recovery instead of publishing 'connected'.
          setConnectionError(null);
          startReconnection();
        }
      };

      const expireConfirmed = () => {
        // Never mutate guest confirmation state if a newer session owns it.
        if (!isCurrentConfirmation()) return;

        // Server committed the match, but the reconciliation window has expired:
        // commit the opening state (and any non-overflowed buffered actions) and
        // transition to expired recovery ('disconnected') without starting a new peer.
        const buffered = queuedGuestMessagesRef.current.splice(0);
        const didOverflow = queuedGuestOverflowedRef.current;
        clearGuestConfirmationState();
        applyInitialState();
        if (!didOverflow) {
          for (const bufferedMsg of buffered) {
            dispatchGameplayMessage(bufferedMsg);
          }
        }
        destroyPeer();
        setConnectionError(null);
        setConnectionStatus('disconnected');
      };

      const abortUnstarted = () => {
        // Never mutate guest confirmation state if a newer session owns it.
        if (!isCurrentConfirmation()) return;

        unconfirmedGuestStartRef.current = null;
        clearGuestConfirmationState();
        destroyPeer();
        setConnectionError(
          'Lost connection to the game room before the match started. Please rejoin.',
        );
        setConnectionStatus('connecting');
      };

      const parkUnconfirmedStart = () => {
        // Never mutate guest confirmation state if a newer session owns it.
        if (!isCurrentConfirmation()) return;

        // Reconciliation expired without a definitive server rejection: stop automatic
        // retries, but retain the opening state and reconnect credentials so an explicit
        // token-based retry can confirm and resume if the server actually started the room.
        const bufferedMessages = queuedGuestMessagesRef.current.splice(0);
        const overflowed = queuedGuestOverflowedRef.current;
        clearGuestConfirmationState();
        if (roomCode && reconnectToken) {
          unconfirmedGuestStartRef.current = {
            roomCode,
            reconnectToken,
            applyInitialState,
            bufferedMessages,
            overflowed,
          };
        }
        destroyPeer();
        setConnectionError(
          'Could not confirm whether the match started while offline. Retry once back online, or go back to the lobby.',
        );
        setConnectionStatus('connecting');
      };

      const confirmation = new AbortController();
      confirmationRef.current = confirmation;
      void confirmGuestOpening(roomCode, reconnectToken, negotiationProgress, confirmation.signal)
        .then((outcome) => {
          if (!isCurrentConfirmation() || confirmationRef.current !== confirmation) return;
          confirmationRef.current = null;
          switch (outcome.type) {
            case 'confirmed': finalizeConfirmed(outcome.promotion); break;
            case 'expired': expireConfirmed(); break;
            case 'rejected': abortUnstarted(); break;
            case 'unknown':
              // A reconnect notification proves that the server committed the deal.
              if (pendingPeerReconnectedRef.current) expireConfirmed();
              else parkUnconfirmedStart();
              break;
          }
        });
    };

    setMessageHandler((msg: PeerMessage) => {
      if (msg.type === 'game-state' && isWaitingForOpening() && isValidResumableGameState(msg.state)) {
        handleGuestInitialState(() => receiveResumeGame(msg.state));
        return;
      }
      switch (msg.type) {
        case 'sync-seed': {
          handleGuestInitialState(() => {
            initGame(msg.seed, msg.dealer, msg.options);
          });
          break;
        }
        case 'resume-game': {
          handleGuestInitialState(() => {
            receiveResumeGame(msg.state);
          });
          break;
        }
        case 'game-action':
        case 'round-ready':
        case 'rematch-ready':
        case 'rematch-start':
        case 'resync-request':
        case 'game-state':
        case 'player-info':
        case 'reaction':
          if (pendingInitialGuestConfirmRef.current) {
            if (!queuedGuestOverflowedRef.current) {
              const serializedBytes = JSON.stringify(msg).length * 2;
              if (
                queuedGuestMessagesRef.current.length + 1 > MAX_QUEUED_GUEST_MESSAGES ||
                queuedGuestBytesRef.current + serializedBytes > MAX_QUEUED_GUEST_BYTES
              ) {
                // Cap reached: release retained messages and request a full-state resync on confirm.
                queuedGuestOverflowedRef.current = true;
                queuedGuestMessagesRef.current = [];
                queuedGuestBytesRef.current = 0;
              } else {
                queuedGuestMessagesRef.current.push(msg);
                queuedGuestBytesRef.current += serializedBytes;
              }
            }
          } else {
            dispatchGameplayMessage(msg);
          }
          break;
      }
    });

    const restoreSignalingSeatPassively = (
      completedNegotiationId: number | null,
      isRetry = false,
    ) => {
      if (passiveRestoreRetryTimerRef.current !== null) {
        clearTimeout(passiveRestoreRetryTimerRef.current);
        passiveRestoreRetryTimerRef.current = null;
      }
      const { gameState, roomCode, reconnectToken, isHost, connectionStatus } =
        useGameStore.getState();
      if (
        !gameState ||
        !roomCode ||
        !reconnectToken ||
        connectionStatus === 'disconnected' ||
        reconnectingRef.current ||
        !isPeerConnected() ||
        !isSignalingConnected()
      ) {
        return;
      }
      const sessionId = sessionIdRef.current;
      const role = isHost ? 'host' : 'guest';
      pendingRejoinRequestsRef.current += 1;
      void rejoinSignalingRoom(
        roomCode,
        role,
        reconnectToken,
        SIGNALING_RECONNECT_TIMEOUT_MS,
        { passive: true, ...(isRetry ? { retry: true } : {}) },
      )
        .then((result) => {
          const latest = useGameStore.getState();
          if (
            sessionIdRef.current !== sessionId ||
            !latest.gameState ||
            latest.roomCode !== roomCode ||
            latest.connectionStatus === 'disconnected'
          ) {
            return;
          }
          passiveRestoreAttemptsRef.current = 0;
          const decision = resolveRejoin(result, negotiationProgress(), latest.isHost, false);
          if (decision.type === 'start' && decision.target.negotiationId !== null) {
            startReplacement(roomCode, decision.target);
            return;
          }
          // Only emit negotiation completion if no newer negotiation superseded this ACK.
          if (
            completedNegotiationId !== null &&
            result.success &&
            activeNegotiationIdRef.current === completedNegotiationId &&
            !reconnectingRef.current &&
            isPeerConnected()
          ) {
            notifyPeerConnected(roomCode, completedNegotiationId);
          }
        })
        .catch(() => {
          // Retry passive seat restoration with a bounded delay while the data channel
          // remains healthy so the server does not expire the unbound seat after 2 minutes.
          const latest = useGameStore.getState();
          if (
            sessionIdRef.current !== sessionId ||
            !latest.gameState ||
            latest.roomCode !== roomCode ||
            latest.connectionStatus === 'disconnected' ||
            reconnectingRef.current ||
            !isPeerConnected() ||
            !isSignalingConnected()
          ) {
            return;
          }
          if (passiveRestoreAttemptsRef.current >= MAX_PASSIVE_RESTORE_ATTEMPTS) {
            return;
          }
          passiveRestoreAttemptsRef.current += 1;
          if (passiveRestoreRetryTimerRef.current !== null) {
            clearTimeout(passiveRestoreRetryTimerRef.current);
          }
          passiveRestoreRetryTimerRef.current = setTimeout(() => {
            passiveRestoreRetryTimerRef.current = null;
            if (sessionIdRef.current !== sessionId) return;
            restoreSignalingSeatPassively(completedNegotiationId, true);
          }, PASSIVE_RESTORE_RETRY_DELAY_MS);
        })
        .finally(() => {
          if (sessionIdRef.current === sessionId) {
            pendingRejoinRequestsRef.current = Math.max(0, pendingRejoinRequestsRef.current - 1);
          }
        });
    };

    const reserveHostOpening = async (roomCode: string, negotiationId: number) => {
      const sessionId = sessionIdRef.current;
      if (pendingHostOpening?.sessionId === sessionId) return;
      const reservation = { sessionId };
      pendingHostOpening = reservation;
      const outcome = await confirmPeerConnected(roomCode, negotiationId, undefined, { reserveOpening: true });
      if (pendingHostOpening !== reservation) return;
      pendingHostOpening = null;
      if (sessionIdRef.current !== sessionId) return;

      // An ACK that was lost in transit may still have reserved the seats.
      // Preserve the deal locally in that case so active recovery can resend it.
      if (outcome === 'rejected') {
        destroyPeer();
        setConnectionError("Couldn't reserve the opening deal. Ask your opponent to reconnect.");
        return;
      }

      const store = useGameStore.getState();
      let delivered: boolean;
      if (store.pendingResumeState) {
        const resumed = store.pendingResumeState;
        if (!matchesSaveRevision(loadSavedGame()?.gameState, resumed)) {
          cancelConnection();
          setConnectionError('The saved match changed. Review the latest save before resuming.');
          return;
        }
        delivered = isPeerConnected() && sendPeerMessage({ type: 'resume-game', state: resumed });
        provisionalInitialResumeRef.current = resumed;
        store.hydrateGame(resumed);
      } else {
        // Allow tests/debugging to pin a specific deck via ?seed= in the URL.
        const seedOverride = import.meta.env.DEV && !import.meta.env.VITE_SENTRY_DSN
          ? new URLSearchParams(globalThis.window?.location.search).get('seed')?.trim()
          : undefined;
        const seed = seedOverride || (
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : Math.random().toString(36).substring(2)
        );
        const dealer = 0;
        const options = store.matchOptions;
        delivered = isPeerConnected() && sendPeerMessage({ type: 'sync-seed', seed, dealer, options });
        provisionalInitialResumeRef.current = null;
        store.initGame(seed, dealer, options);
      }

      if (delivered && isPeerConnected()) {
        setConnectionStatus('connected');
        store.sendPlayerInfo();
      } else {
        destroyPeer();
        startReconnection();
      }
    };

    setStatusHandler((status) => {
      if (status === 'connected') {
        // The reconnect deadline is terminal: if a replacement channel opens after the
        // deadline has elapsed (before the timeout callback fires), fail recovery instead.
        if (reconnectingRef.current && performance.now() >= reconnectDeadlineRef.current) {
          failReconnection(reconnectAttemptIdRef.current);
          return;
        }
        const completedNegotiationId = activeNegotiationIdRef.current;
        completedNegotiationIdRef.current = completedNegotiationId;
        clearReconnectState();
        startedNegotiationIdRef.current = null;
        setConnectionError(null);

        const store = useGameStore.getState();
        if (!store.gameState) {
          if (store.isHost && store.roomCode) {
            void reserveHostOpening(store.roomCode, completedNegotiationId);
          } else if (isWaitingForOpening(store)) {
            // A host on a replacement channel can send a full snapshot in lieu
            // of the original opening message; request it if the channel goes quiet.
            requestMissingOpening();
          }
        } else {
          // Reconnected during an active game: restore signaling seat (in case
          // signaling reconnected on a new socket during ICE recovery), notify
          // server that this specific negotiation completed, and resync state.
          setConnectionStatus('connected');
          if (store.roomCode) {
            if (isSignalingConnected() && store.reconnectToken) {
              restoreSignalingSeatPassively(completedNegotiationId);
            } else {
              notifyPeerConnected(store.roomCode, completedNegotiationId);
            }
          }
          if (store.isHost) {
            store.sendFullState();
          } else {
            store.requestResync();
          }
          store.sendPlayerInfo();
        }
      } else if (status === 'disconnected') {
        clearOpeningRequest();
        const store = useGameStore.getState();
        if (store.gameState || isWaitingForOpening(store)) {
          if (reconnectingRef.current) {
            // A replacement peer (or ICE restart) failed before the reconnect
            // deadline expired: coordinate a fresh negotiation within the deadline.
            const attemptId = reconnectAttemptIdRef.current;
            if (iceFallbackTimerRef.current !== null) {
              clearTimeout(iceFallbackTimerRef.current);
              iceFallbackTimerRef.current = null;
              void escalateToSignalingRejoin(attemptId, false);
            } else {
              scheduleSignalingRetry(attemptId, true, activeNegotiationIdRef.current);
            }
          } else {
            startReconnection();
          }
        } else if (
          !pendingInitialGuestConfirmRef.current &&
          pendingHostOpening?.sessionId !== sessionIdRef.current
        ) {
          setConnectionError(
            "Couldn't establish a direct connection. This often happens on cellular networks. Try Wi-Fi, or tap Back and try again.",
          );
        }
      }
    });

    const socket = getSocket();

    // When signaling reconnects during an active game:
    // - If active recovery is waiting (e.g. after peerPresent: false and a signaling blip),
    //   resume active rejoin on the new socket within the existing deadline (unless already in flight).
    // - Otherwise, passively restore our signaling seat while the WebRTC data channel stays open.
    const handleSignalingConnect = () => {
      if (reconnectingRef.current && !isPeerConnected()) {
        if (!activeRejoinInFlightRef.current && iceFallbackTimerRef.current === null) {
          let isRetry = false;
          let failedNegotiationId: number | undefined;
          if (signalingRetryTimerRef.current !== null) {
            clearTimeout(signalingRetryTimerRef.current);
            signalingRetryTimerRef.current = null;
            const scheduled = pendingScheduledRetryRef.current;
            pendingScheduledRetryRef.current = null;
            if (scheduled) {
              // Apply retry metadata only for the current negotiation. A stale retry's
              // metadata is discarded, while the rejoin below still binds the new socket.
              if (scheduled.armedNegotiationId === activeNegotiationIdRef.current) {
                isRetry = scheduled.isRetry;
                failedNegotiationId = scheduled.failedNegotiationId;
              }
            }
          }
          void escalateToSignalingRejoin(
            reconnectAttemptIdRef.current,
            isRetry,
            failedNegotiationId,
          );
        }
        return;
      }
      restoreSignalingSeatPassively(null);
    };

    const resetProvisionalHostState = (gameState: GameState | null) => {
      pendingHostOpening = null;
      clearReconnectState();
      destroyPeer();
      startedNegotiationIdRef.current = null;
      completedNegotiationIdRef.current = null;
      activeNegotiationIdRef.current = 0;
      if (gameState) {
        setGameContext(null, 0);
        const resumeToRestore =
          gameState.sequenceNumber > 0 ? gameState : provisionalInitialResumeRef.current;
        provisionalInitialResumeRef.current = null;
        useGameStore.setState({
          gameState: null,
          pendingResumeState: resumeToRestore,
        });
      } else {
        provisionalInitialResumeRef.current = null;
      }
    };

    const handlePeerJoined = () => {
      const { roomCode, gameState, isHost } = useGameStore.getState();
      if (!roomCode || !isHost) return;
      // A fresh join can replace a failed provisional opening on legacy servers.
      if (gameState || pendingHostOpening?.sessionId === sessionIdRef.current) {
        resetProvisionalHostState(gameState);
        setConnectionStatus('in-lobby');
      }
      setConnectionError(null);
      openPeer(true, roomCode);
    };

    const handlePeerJoinCancelled = () => {
      const { gameState, isHost, roomCode } = useGameStore.getState();
      if (!isHost || !roomCode) return;
      // Before the server reserves the opening, a cancelled join returns the
      // host to a joinable lobby and preserves any saved match for resumption.
      resetProvisionalHostState(gameState);
      setConnectionError(null);
      setConnectionStatus('in-lobby');
    };

    const handlePeerReconnected = (data?: { role?: string; negotiationId?: number }) => {
      const { roomCode, isHost, gameState, connectionStatus } = useGameStore.getState();
      // Treat the 18-second reconnect deadline as terminal: once disconnected,
      // late peer-reconnected notifications must not revive the session.
      if (!roomCode || connectionStatus === 'disconnected') return;

      const negotiationId = data?.negotiationId ?? null;
      if (!gameState) {
        // Retain peer-reconnected notifications received while the guest is awaiting
        // initial confirmation OR resuming a parked unconfirmed opening so the matching
        // peer starts as soon as the opening state is applied.
        if (pendingInitialGuestConfirmRef.current || unconfirmedGuestStartRef.current !== null) {
          const prev = pendingPeerReconnectedRef.current;
          if (
            !prev ||
            (negotiationId !== null &&
              (prev.negotiationId === null || negotiationId > prev.negotiationId))
          ) {
            pendingPeerReconnectedRef.current = { negotiationId, initiator: isHost };
          }
          return;
        }
        if (!isWaitingForOpening()) return;
      }
      if (reconnectingRef.current && performance.now() >= reconnectDeadlineRef.current) return;
      if (
        negotiationId !== null &&
        (negotiationId < activeNegotiationIdRef.current ||
          (completedNegotiationIdRef.current !== null &&
            negotiationId <= completedNegotiationIdRef.current) ||
          startedNegotiationIdRef.current === negotiationId)
      ) {
        return;
      }

      if (iceFallbackTimerRef.current !== null) {
        clearTimeout(iceFallbackTimerRef.current);
        iceFallbackTimerRef.current = null;
      }
      if (signalingRetryTimerRef.current !== null) {
        clearTimeout(signalingRetryTimerRef.current);
        signalingRetryTimerRef.current = null;
        pendingScheduledRetryRef.current = null;
      }

      // A peer-reconnected event also proves the room was reserved.
      unstartedGuestAttempt = null;
      startReplacement(roomCode, { negotiationId, initiator: isHost });
    };

    const handleLobbyExpired = (data?: { roomCode?: string }) => {
      const store = useGameStore.getState();
      if (!store.roomCode || store.roomCode !== data?.roomCode || store.gameState) return;
      cancelConnection();
      setConnectionError('This table expired. Create a new table to get a fresh invite.');
    };

    const handleSignalingDisconnect = () => {
      // The server closes an unreserved lobby as soon as its host leaves.
      // Once an opening is in flight the server may already have reserved it.
      const { isHost, connectionStatus, gameState } = useGameStore.getState();
      if (!isHost || connectionStatus !== 'in-lobby' || gameState ||
          pendingHostOpening?.sessionId === sessionIdRef.current) return;
      cancelConnection();
      setConnectionError('The table closed when the connection dropped. Create a new table to get a fresh invite.');
    };

    const handlePeerDisconnected = (data?: { preserved?: boolean; roomCode?: string }) => {
      const { gameState, connectionStatus, roomCode: storeRoomCode } = useGameStore.getState();
      const eventRoomCode =
        typeof data?.roomCode === 'string' ? data.roomCode.trim().toUpperCase() : null;
      const currentRoomCode =
        pendingJoinRoomCodeRef.current ??
        storeRoomCode?.trim().toUpperCase() ??
        unconfirmedGuestStartRef.current?.roomCode ??
        null;
      if (eventRoomCode && (!currentRoomCode || eventRoomCode !== currentRoomCode)) {
        // Ignore stale disconnect/closure notifications from a previous room.
        return;
      }

      // Handle explicit departures before checking the data channel so the
      // remaining peer never enters recovery for a room the opponent closed.
      if (data?.preserved === false) {
        unconfirmedGuestStartRef.current = null;
        clearGuestConfirmationState();
        clearReconnectState();
        pendingRejoinRequestsRef.current = 0;
        pendingFutureSignalsRef.current = [];
        pendingFutureSignalBytesRef.current = 0;
        startedNegotiationIdRef.current = null;
        sessionIdRef.current += 1;
        destroyPeer();
        setConnectionStatus('disconnected');
        return;
      }

      // Once the WebRTC data channel is open, unexpected signaling disconnects
      // shouldn't block an active game; real peer drops are reported by peer.ts.
      if (isPeerConnected()) return;

      // While guest initial confirmation is in flight or a parked unconfirmed start
      // is awaiting an explicit retry, a preserved disconnect means the server still
      // reserves the room; leave confirmation / retry in control instead of showing disconnected.
      if (pendingInitialGuestConfirmRef.current || unconfirmedGuestStartRef.current !== null) return;

      if (gameState || isWaitingForOpening()) {
        // Keep the 18-second reconnect deadline terminal: once disconnected,
        // preserved disconnect notifications must not start a fresh attempt.
        if (connectionStatus === 'disconnected') return;
        // Opponent dropped unexpectedly — keep/start reconnection until grace expires.
        startReconnection();
        return;
      }

      destroyPeer();
      setConnectionStatus('disconnected');
    };

    // Buffer signals belonging to a pending negotiation while:
    // - joinGame is awaiting join-room before the initial negotiation-0 peer is installed, OR
    // - the guest is awaiting initial confirmation, active reconnection is running, OR any
    //   rejoin request is still awaiting its ACK (for strictly newer negotiations).
    const handlePendingFutureSignal = (data?: { signal?: unknown; roomCode?: string }) => {
      const bufferingInitialJoin = awaitingInitialJoinPeerRef.current;
      if (
        !bufferingInitialJoin &&
        !pendingInitialGuestConfirmRef.current &&
        !reconnectingRef.current &&
        pendingRejoinRequestsRef.current <= 0
      ) {
        return;
      }
      if (!data || !isSignalPayload(data.signal)) return;
      const eventRoomCode =
        typeof data.roomCode === 'string' ? data.roomCode.trim().toUpperCase() : null;
      const targetRoomCode =
        pendingJoinRoomCodeRef.current ??
        useGameStore.getState().roomCode?.trim().toUpperCase() ??
        unconfirmedGuestStartRef.current?.roomCode ??
        null;
      if (eventRoomCode && targetRoomCode && eventRoomCode !== targetRoomCode) {
        return;
      }
      const sigNegId = data.signal.negotiationId ?? (bufferingInitialJoin ? 0 : undefined);
      const shouldBuffer =
        sigNegId !== undefined &&
        (bufferingInitialJoin
          ? sigNegId >= activeNegotiationIdRef.current
          : sigNegId > activeNegotiationIdRef.current);
      if (
        shouldBuffer &&
        pendingFutureSignalsRef.current.length < MAX_PENDING_FUTURE_SIGNALS
      ) {
        const estimatedBytes = JSON.stringify(data.signal).length * 2;
        if (
          pendingFutureSignalBytesRef.current + estimatedBytes <=
          MAX_PENDING_FUTURE_SIGNAL_BYTES
        ) {
          pendingFutureSignalsRef.current.push({
            signal: data.signal,
            bytes: estimatedBytes,
            roomCode: eventRoomCode,
          });
          pendingFutureSignalBytesRef.current += estimatedBytes;
        }
      }
    };

    socket.on('connect', handleSignalingConnect);
    socket.on('disconnect', handleSignalingDisconnect);
    socket.on('signal', handlePendingFutureSignal);
    socket.on('lobby-expired', handleLobbyExpired);
    socket.on('peer-joined', handlePeerJoined);
    socket.on('peer-join-cancelled', handlePeerJoinCancelled);
    socket.on('peer-reconnected', handlePeerReconnected);
    socket.on('peer-disconnected', handlePeerDisconnected);

    return () => {
      sessionIdRef.current += 1;
      startedNegotiationIdRef.current = null;
      completedNegotiationIdRef.current = null;
      provisionalInitialResumeRef.current = null;
      retryGuestOpeningRef.current = null;
      pendingRejoinRequestsRef.current = 0;
      unconfirmedGuestStartRef.current = null;
      resumeUnconfirmedStartRef.current = null;
      clearGuestConfirmationState();
      clearReconnectState();
      socket.off('connect', handleSignalingConnect);
      socket.off('disconnect', handleSignalingDisconnect);
      socket.off('signal', handlePendingFutureSignal);
      socket.off('lobby-expired', handleLobbyExpired);
      socket.off('peer-joined', handlePeerJoined);
      socket.off('peer-join-cancelled', handlePeerJoinCancelled);
      socket.off('peer-reconnected', handlePeerReconnected);
      socket.off('peer-disconnected', handlePeerDisconnected);
      destroyPeer();
      disconnectSignaling();
    };
  }, [
    cancelConnection,
    clearGuestConfirmationState,
    clearOpeningRequest,
    clearReconnectState,
    openPeer,
    setConnectionStatus,
    setConnectionError,
    initGame,
    receiveResumeGame,
    receiveAction,
    receiveRoundReady,
    receiveRematchReady,
    receiveRematchStart,
    sendFullState,
    receiveGameState,
    receivePlayerInfo,
    receiveReaction,
  ]);

  const createTable = useCallback(async (savedState: GameState | null) => {
    const sessionId = ++sessionIdRef.current;
    startedNegotiationIdRef.current = null;
    activeNegotiationIdRef.current = 0;
    completedNegotiationIdRef.current = null;
    provisionalInitialResumeRef.current = null;
    pendingRejoinRequestsRef.current = 0;
    unconfirmedGuestStartRef.current = null;
    clearGuestConfirmationState();
    clearReconnectState();
    setConnectionError(null);
    setPendingResumeState(null);
    await connectSignaling();
    if (sessionIdRef.current !== sessionId) return;
    const { code, reconnectToken } = await createSignalingRoom();
    if (sessionIdRef.current !== sessionId) {
      leaveSignalingRoom({ code, role: 'host', token: reconnectToken });
      return;
    }
    setPendingResumeState(savedState);
    setRoomCode(code);
    setReconnectToken(reconnectToken);
    setIsHost(true);
    setLocalPlayer(0);
    setConnectionStatus('in-lobby');
  }, [
    clearGuestConfirmationState,
    clearReconnectState,
    setConnectionError,
    setPendingResumeState,
    setRoomCode,
    setReconnectToken,
    setIsHost,
    setLocalPlayer,
    setConnectionStatus,
  ]);

  const hostGame = useCallback(() => createTable(null), [createTable]);
  const resumeGame = useCallback((state: GameState) => createTable(state), [createTable]);

  const joinGame = useCallback(async (code: string) => {
    const normalizedCode = code.trim().toUpperCase();
    // While guest initial confirmation is actively resolving for this room, keep
    // confirmation in control until it succeeds, rejects, or parks the opening.
    if (
      pendingInitialGuestConfirmRef.current &&
      useGameStore.getState().roomCode === normalizedCode
    ) {
      return;
    }
    if (retryGuestOpeningRef.current?.(normalizedCode)) return;
    const savedUnconfirmed =
      unconfirmedGuestStartRef.current?.roomCode === normalizedCode
        ? unconfirmedGuestStartRef.current
        : null;
    if (!savedUnconfirmed) {
      unconfirmedGuestStartRef.current = null;
    }

    const mySessionId = ++sessionIdRef.current;
    startedNegotiationIdRef.current = null;
    activeNegotiationIdRef.current = 0;
    completedNegotiationIdRef.current = null;
    provisionalInitialResumeRef.current = null;
    pendingRejoinRequestsRef.current = 0;
    clearGuestConfirmationState();
    clearReconnectState();
    destroyPeer();
    pendingJoinRoomCodeRef.current = normalizedCode;
    setConnectionError(null);
    setPendingResumeState(null);
    try {
      await connectSignaling();
      if (sessionIdRef.current !== mySessionId) return;

      if (savedUnconfirmed) {
        // Stop if the room was explicitly closed while signaling was connecting.
        if (unconfirmedGuestStartRef.current !== savedUnconfirmed) return;
        let rejoinTracked = false;
        try {
          pendingRejoinRequestsRef.current += 1;
          rejoinTracked = true;
          // A parked guest holds no offer for any prior negotiation, so pass retry: true
          // (without failedNegotiationId) to mint a fresh negotiation and notify the host
          // even on the same socket within the dedupe window.
          const rejoinResult = await rejoinSignalingRoom(
            normalizedCode,
            'guest',
            savedUnconfirmed.reconnectToken,
            SIGNALING_RECONNECT_TIMEOUT_MS,
            { passive: false, retry: true },
          );
          // Abort if a newer session started OR a remote room closure invalidated the parked start.
          if (
            sessionIdRef.current !== mySessionId ||
            unconfirmedGuestStartRef.current !== savedUnconfirmed
          ) {
            return;
          }
          if (rejoinResult.success) {
            setRoomCode(normalizedCode);
            setReconnectToken(savedUnconfirmed.reconnectToken);
            setIsHost(false);
            setLocalPlayer(1);
            resumeUnconfirmedStartRef.current?.(savedUnconfirmed, rejoinResult);
            return;
          }
          // Server explicitly confirmed the room never started or expired:
          // discard the parked opening state and fall through to a fresh join.
          unconfirmedGuestStartRef.current = null;
        } finally {
          if (rejoinTracked && sessionIdRef.current === mySessionId) {
            pendingRejoinRequestsRef.current = Math.max(0, pendingRejoinRequestsRef.current - 1);
          }
        }
      }

      awaitingInitialJoinPeerRef.current = true;
      const result = await joinSignalingRoom(
        normalizedCode,
        undefined,
        () => sessionIdRef.current === mySessionId,
      );
      if (sessionIdRef.current !== mySessionId) return;
      if (!result.success) {
        throw new Error(result.error || 'Failed to join room');
      }

      setRoomCode(normalizedCode);
      setReconnectToken(result.reconnectToken ?? null);
      setIsHost(false);
      setLocalPlayer(1);
      setConnectionStatus('connecting');

      awaitingInitialJoinPeerRef.current = false;
      openPeer(false, normalizedCode);
    } finally {
      if (sessionIdRef.current === mySessionId) {
        pendingJoinRoomCodeRef.current = null;
        awaitingInitialJoinPeerRef.current = false;
      }
    }
  }, [
    clearGuestConfirmationState,
    clearReconnectState,
    openPeer,
    setConnectionError,
    setPendingResumeState,
    setRoomCode,
    setReconnectToken,
    setIsHost,
    setLocalPlayer,
    setConnectionStatus,
  ]);

  return { hostGame, resumeGame, joinGame, cancelConnection };
}
