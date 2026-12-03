import { useState, useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Chess, Move, Square } from 'chess.js';
import ChessBoard from '@/components/ChessBoard';
import PromotionDialog from '@/components/PromotionDialog';
import { isPromotionMove } from '@/lib/chess';
import AppLayout from '@/components/AppLayout';
import { useAuth } from '@/contexts/AuthContext';
import { isAdminRole } from '@/lib/roles';
import { Lock, CheckCircle, Puzzle as PuzzleIcon, ArrowRight, ArrowLeft, RotateCcw, Lightbulb, ShieldOff, Plus, Edit3, GripVertical, Save, X, Loader2, Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog';
import { toast } from 'sonner';
import { useChessSound } from '@/hooks/useChessSound';
import { useActivityTracker } from '@/hooks/useActivityTracker';
import type { MoveNode } from '@/components/VisualBoardEditor';

const API_BASE_URL = import.meta.env.VITE_API_URL ;

interface PuzzlesProps {
  practiceMode?: boolean;
}

const delay = (milliseconds: number) =>
  new Promise<void>(resolve => window.setTimeout(resolve, milliseconds));

const mateInWordCounts: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15
};

const getMateInMoveCount = (categoryName: string): number | null => {
  const match = categoryName.trim().match(
    /^mate\s+in\b.*\b(1[0-5]|[1-9]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen)\s*$/i
  );
  if (!match) return null;
  const value = match[1].toLowerCase();
  return mateInWordCounts[value] ?? Number(value);
};

const getStockfishMove = (fen: string): Promise<string> => new Promise((resolve, reject) => {
  let worker: Worker;
  try {
    worker = new Worker('/stockfish-18-lite-single.js');
  } catch (error) {
    reject(error);
    return;
  }

  let timeout: number | null = null;
  let finished = false;
  const finish = (error?: Error, move?: string) => {
    if (finished) return;
    finished = true;
    if (timeout !== null) window.clearTimeout(timeout);
    worker.terminate();
    if (error) reject(error);
    else if (move) resolve(move);
    else reject(new Error('Stockfish returned no legal move.'));
  };

  const finishWithLegalFallback = (reason: string) => {
    const fallbackMove = new Chess(fen).moves({ verbose: true })[0];
    if (!fallbackMove) {
      finish(new Error(`${reason} No legal fallback move is available.`));
      return;
    }

    const fallbackUci = `${fallbackMove.from}${fallbackMove.to}${fallbackMove.promotion || ''}`;
    console.warn(`${reason} Using legal fallback move ${fallbackUci}.`);
    finish(undefined, fallbackUci);
  };

  worker.onerror = () => finish(new Error('Stockfish could not analyze this position.'));
  worker.onmessage = (event: MessageEvent<string>) => {
    const line = String(event.data).trim();
    if (line === 'uciok') {
      worker.postMessage('isready');
    } else if (line === 'readyok') {
      worker.postMessage(`position fen ${fen}`);
      timeout = window.setTimeout(() => finishWithLegalFallback('Stockfish search timed out.'), 60000);
      worker.postMessage('go depth 12');
    } else if (line.startsWith('bestmove ')) {
      const move = line.match(/^bestmove\s+([a-h][1-8][a-h][1-8][qrbn]?)/)?.[1];
      const legalMove = move && new Chess(fen).moves({ verbose: true }).find(
        candidate => `${candidate.from}${candidate.to}${candidate.promotion || ''}` === move
      );
      if (legalMove && move) finish(undefined, move);
      else finishWithLegalFallback('Stockfish returned an invalid or illegal move.');
    }
  };
  worker.postMessage('uci');
});

interface HistoryStep {
  fen: string;
  san?: string;
  from?: Square;
  to?: Square;
  label?: string;
}

interface PuzzleCategory {
  id: string;
  name: string;
  description: string;
  count: number;
  unlocked: boolean;
  accessLimit: number; // 0 = unlimited, >0 = limited
  icon: string;
  order_index?: number; // Admin-defined display order
  isEnabled?: boolean;
  isLocked?: boolean;
  allowedGroups?: string[];
  groupsConfigured?: boolean;
}

interface CategoryOrder {
  categoryId: string;
  order_index: number;
  isEnabled?: boolean;
  allowedGroups?: string[];
  groupsConfigured?: boolean;
}

interface PuzzleData {
  _id: string;
  name: string;
  category: string;
  description: string;
  fen: string;
  solution: string[];
  hint: string;
  difficulty: string;
  icon: string;
  isEnabled: boolean;
  isLocked?: boolean;
  originalIndex?: number;
  preloadedMove?: string;
  successMessage?: string;
  moveTree?: MoveNode[]; // Branching move tree (flat nodes with parentId refs)
}

interface UserWithGroup {
  groupId?: string;
}

interface ContentAccess {
  practiceWithAiAccess?: {
    [category: string]: {
      enabled: boolean;
      hidden?: boolean;
      limit: number;
      rangeStart?: number;
      rangeEnd?: number;
      specificPuzzles?: number[];
    };
  };
  puzzleAccess: {
    [category: string]: {
      enabled: boolean;
      limit: number; // 0 = unlimited
      rangeStart?: number; // 1-based inclusive
      rangeEnd?: number; // 1-based inclusive
      specificPuzzles?: number[]; // specific 1-based puzzle numbers
    };
  };
  openingAccess: {
    enabled: boolean;
    allowedOpenings: string[];
  };
  bestGamesAccess: {
    enabled: boolean;
    allowedGames: string[];
  };
}

// Default categories
const defaultCategories: PuzzleCategory[] = [
  { id: 'mate-in-1', name: 'Mate in 1', description: 'Find the winning move', count: 0, unlocked: true, accessLimit: 0, icon: '♔' },
  { id: 'mate-in-2', name: 'Mate in 2', description: 'Two moves to victory', count: 0, unlocked: true, accessLimit: 0, icon: '♕' },
  { id: 'mate-in-3', name: 'Mate in 3', description: 'Three move combinations', count: 0, unlocked: true, accessLimit: 0, icon: '♖' },
  { id: 'pins', name: 'Pins', description: 'Master the pin tactic', count: 0, unlocked: true, accessLimit: 0, icon: '♗' },
  { id: 'forks', name: 'Forks', description: 'Double attack patterns', count: 0, unlocked: true, accessLimit: 0, icon: '♘' },
  { id: 'traps', name: 'Traps', description: 'Lure your opponent', count: 0, unlocked: true, accessLimit: 0, icon: '♙' },
];

const isMateInCategory = (categoryId: string | undefined): boolean =>
  /^mate[\s-]+in[\s-]+\d+$/i.test(categoryId || '');

const getPuzzleSolutionLine = (puzzle: PuzzleData): string => {
  const solutionMoves: string[] = [];
  if (puzzle.moveTree?.length) {
    let parentId: string | null = null;
    for (let index = 0; index < puzzle.moveTree.length; index += 1) {
      const nextNode = puzzle.moveTree.find(node => node.parentId === parentId);
      if (!nextNode) break;
      solutionMoves.push(nextNode.move);
      parentId = nextNode.id;
    }
  } else {
    solutionMoves.push(...(puzzle.solution || []));
  }

  const position = new Chess(puzzle.fen);
  const notation: string[] = [];
  const applyMove = (rawMove: string) => {
    const candidate = rawMove.split(',')[0].trim();
    const uciMove = candidate.match(/^([a-h][1-8])([a-h][1-8])([qrbn])?$/i);
    return uciMove
      ? position.move({
        from: uciMove[1].toLowerCase() as Square,
        to: uciMove[2].toLowerCase() as Square,
        ...(uciMove[3] ? { promotion: uciMove[3].toLowerCase() as 'q' | 'r' | 'b' | 'n' } : {}),
      })
      : position.move(candidate);
  };

  if (puzzle.preloadedMove) {
    try {
      applyMove(puzzle.preloadedMove);
    } catch {
      return solutionMoves.join(' ');
    }
  }

  for (const rawMove of solutionMoves) {
    const fenParts = position.fen().split(' ');
    const prefix = fenParts[1] === 'w'
      ? `${fenParts[5]}. `
      : notation.length === 0 ? `${fenParts[5]}... ` : '';
    try {
      notation.push(`${prefix}${applyMove(rawMove).san}`);
    } catch {
      return solutionMoves.join(' ');
    }
  }
  return notation.join(' ');
};

const Puzzles = ({ practiceMode = false }: PuzzlesProps) => {
  const { user, token } = useAuth();
  const navigate = useNavigate();
  const { trackPageVisit, trackPuzzleAttempt } = useActivityTracker();
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [customCategories, setCustomCategories] = useState<Array<{ id: string, name: string, description?: string, icon?: string }>>([]);
  const [groups, setGroups] = useState<Array<{ _id: string; name: string }>>([]);

  const [puzzleCategories, setPuzzleCategories] = useState<PuzzleCategory[]>(defaultCategories);
  const [isInitializing, setIsInitializing] = useState(true);
  const [hasPuzzles, setHasPuzzles] = useState(false);
  const [categoryPuzzles, setCategoryPuzzles] = useState<PuzzleData[]>([]);
  const [isLoadingCategoryPuzzles, setIsLoadingCategoryPuzzles] = useState(false);
  const [categoryPuzzleLoadError, setCategoryPuzzleLoadError] = useState<string | null>(null);
  const [completedPuzzleIds, setCompletedPuzzleIds] = useState<Set<string>>(() => new Set());
  const [puzzleProgressLoaded, setPuzzleProgressLoaded] = useState(false);
  const [puzzleProgressError, setPuzzleProgressError] = useState<string | null>(null);
  const [currentPuzzleIndex, setCurrentPuzzleIndex] = useState(0);
  const [game, setGame] = useState(new Chess());
  const [solved, setSolved] = useState(false);
  const [attempts, setAttempts] = useState(0);
  const [lastMove, setLastMove] = useState<{ from: Square; to: Square } | null>(null);
  const [showHint, setShowHint] = useState(false);
  const [contentAccess, setContentAccess] = useState<ContentAccess | null>(null);
  const [contentAccessLoadError, setContentAccessLoadError] = useState<string | null>(null);
  const { playSound } = useChessSound();
  const [currentMoveIndex, setCurrentMoveIndex] = useState(0); // Track which move in the solution we're on (legacy flat-array fallback)
  const [currentNodeId, setCurrentNodeId] = useState<string | null>(null); // Tree-based: ID of the last correctly-played node
  const [preloadedMoveExecuted, setPreloadedMoveExecuted] = useState(false); // Track if preloaded move has been executed
  const [isProcessingMove, setIsProcessingMove] = useState(false);
  const [practiceFollowingSolution, setPracticeFollowingSolution] = useState(true);
  const [practiceOffSolutionMoveCount, setPracticeOffSolutionMoveCount] = useState(0);
  const [showPracticeResetDialog, setShowPracticeResetDialog] = useState(false);
  const [showPracticeMoveLimitDialog, setShowPracticeMoveLimitDialog] = useState(false);
  const [showPracticeLossDialog, setShowPracticeLossDialog] = useState(false);
  const [practiceResetPromptDismissed, setPracticeResetPromptDismissed] = useState(false);
  const [practiceResetWarningVisible, setPracticeResetWarningVisible] = useState(false);
  const practiceResetDecisionResolver = useRef<((continueWithAI: boolean) => void) | null>(null);
  const [boardOrientation, setBoardOrientation] = useState<'white' | 'black'>('white'); // Fixed orientation per puzzle
  const [moveHistory, setMoveHistory] = useState<HistoryStep[]>([]); // Full move history for Back/Next navigation
  const [historyIndex, setHistoryIndex] = useState<number>(0); // Current index in moveHistory being viewed
  const [adminAnalysisMode, setAdminAnalysisMode] = useState(true);
  const [adminModeSwitchStatus, setAdminModeSwitchStatus] = useState<
    'switching-ai' | 'switching-analysis' | 'switched-ai' | 'switched-analysis' | null
  >(null);
  const [solutionControlsOpenFor, setSolutionControlsOpenFor] = useState<string | null>(null);
  const [shownSolutionFor, setShownSolutionFor] = useState<string | null>(null);

  // Reorder mode state (admin only)
  const [isReorderMode, setIsReorderMode] = useState(false);
  const [reorderList, setReorderList] = useState<PuzzleCategory[]>([]);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [selectedReorderIndex, setSelectedReorderIndex] = useState<number | null>(null);
  const [categoryOrder, setCategoryOrder] = useState<CategoryOrder[]>([]);
  const [savingOrder, setSavingOrder] = useState(false);

  const isAdmin = isAdminRole(user?.role);
  const reorderablePuzzleCategories = puzzleCategories.filter(category => category.count > 0);
  const currentPuzzle = categoryPuzzles[currentPuzzleIndex];
  const currentPuzzleId = currentPuzzle?._id;
  const puzzleAttemptStartedAt = useRef(Date.now());
  useEffect(() => {
    puzzleAttemptStartedAt.current = Date.now();
  }, [currentPuzzleId]);

  const recordPuzzleAttempt = useCallback((
    puzzleId: string,
    puzzleName: string,
    category: string,
    result: 'passed' | 'failed',
    attemptNumber: number,
    attemptId?: string,
    puzzleNumber?: number,
    isPracticeMode = false
  ) => {
    const timeSpentSeconds = Math.min(
      3600,
      Math.max(0, Math.round((Date.now() - puzzleAttemptStartedAt.current) / 1000))
    );
    puzzleAttemptStartedAt.current = Date.now();
    return trackPuzzleAttempt(
      puzzleId,
      puzzleName,
      category,
      result,
      attemptNumber,
      attemptId,
      puzzleNumber,
      isPracticeMode,
      timeSpentSeconds
    );
  }, [trackPuzzleAttempt]);

  const getPuzzleDisplayNumber = (p: PuzzleData | undefined, idx: number) => {
    return `#${p?.originalIndex || idx + 1}`;
  };

  useEffect(() => {
    if (practiceMode) window.scrollTo(0, 0);
  }, [practiceMode]);

  // Track page visit
  useEffect(() => {
    trackPageVisit(practiceMode ? 'Puzzles with AI' : 'Puzzles');
  }, [practiceMode, trackPageVisit]);

  // Track category change
  useEffect(() => {
    if (selectedCategory) {
      const categoryName = puzzleCategories.find(c => c.id === selectedCategory)?.name || selectedCategory;
      trackPageVisit(`${practiceMode ? 'Puzzles with AI' : 'Puzzles'} - ${categoryName}`);
    }
  }, [selectedCategory, practiceMode]);

  useEffect(() => {
    if (solved && currentPuzzleId) {
      setCompletedPuzzleIds(previous => new Set(previous).add(currentPuzzleId));
    }
  }, [solved, currentPuzzleId]);

  useEffect(() => {
    // Load puzzle categories from server first, then load puzzles with those categories
    const init = async () => {
      if (!token) return;
      const cats = await loadCustomCategories();
      const orderData = await loadCategoryOrder();
      if (isAdmin) await loadGroups();
      await loadPuzzles(cats, orderData);
      if (!isAdmin) {
        await loadContentAccess();
        try {
          if (!user?.id) throw new Error('Student account could not be identified');
          const response = await fetch(`${API_BASE_URL}/users/${user.id}/puzzle-progress`, {
            headers: { Authorization: `Bearer ${token}` }
          });
          if (!response.ok) throw new Error(`Failed to load puzzle progress (HTTP ${response.status})`);
          const progress: Array<{ puzzleDetails?: Array<{ puzzleId: string; solved: boolean }> }> =
            await response.json();
          setCompletedPuzzleIds(new Set(
            progress.flatMap(category =>
              (category.puzzleDetails || [])
                .filter(puzzle => puzzle.solved)
                .map(puzzle => puzzle.puzzleId)
            )
          ));
          setPuzzleProgressError(null);
        } catch (error) {
          console.error('Load puzzle progress error:', error);
          setPuzzleProgressError(error instanceof Error ? error.message : 'Failed to load puzzle progress');
        } finally {
          setPuzzleProgressLoaded(true);
        }
      } else {
        setPuzzleProgressLoaded(true);
      }
      setIsInitializing(false);
    };
    init();
  }, [isAdmin, token, user?.id]);

  const loadGroups = async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/groups`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (response.ok) setGroups(await response.json());
    } catch (error) {
      console.error('Failed to load groups:', error);
    }
  };

  // Load category display order from API
  const loadCategoryOrder = async (): Promise<CategoryOrder[]> => {
    try {
      const response = await fetch(`${API_BASE_URL}/puzzle-category-order`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (response.ok) {
        const data: CategoryOrder[] = await response.json();
        setCategoryOrder(data);
        return data;
      }
    } catch (error) {
      console.error('Failed to load category order');
    }
    return [];
  };

  // Save category order (admin only)
  const saveCategoryOrder = async (orderedCategories: PuzzleCategory[]) => {
    setSavingOrder(true);
    try {
      const order = orderedCategories.map((cat, idx) => ({
        categoryId: cat.id,
        order_index: idx
      }));
      const response = await fetch(`${API_BASE_URL}/puzzle-category-order`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ order }),
      });
      if (response.ok) {
        const updatedOrder: CategoryOrder[] = await response.json();
        setCategoryOrder(updatedOrder);
        // Apply new order to puzzle categories
        const orderMap = new Map(updatedOrder.map(o => [o.categoryId, o.order_index]));
        const sorted = [...orderedCategories].map((cat, idx) => ({ ...cat, order_index: idx }));
        setPuzzleCategories(sorted);
        toast.success('Category order saved!');
        setIsReorderMode(false);
      } else {
        toast.error('Failed to save order');
      }
    } catch (error) {
      console.error('Save category order error:', error);
      toast.error('Failed to save order');
    }
    setSavingOrder(false);
  };

  // Drag and drop handlers for category reordering — live reorder on dragOver (same as puzzle rearrange)
  const handleDragStart = (index: number) => {
    setDragIndex(index);
  };

  const handleDragOver = (e: React.DragEvent, index: number) => {
    e.preventDefault();
    if (dragIndex === null || dragIndex === index) return;

    setDragOverIndex(index);

    // Live reorder: splice dragged item to new position immediately
    const updated = [...reorderList];
    const dragged = updated[dragIndex];
    updated.splice(dragIndex, 1);
    updated.splice(index, 0, dragged);
    setReorderList(updated);
    setDragIndex(index); // Track dragged item's new position
  };

  const handleDragEnd = () => {
    setDragIndex(null);
    setDragOverIndex(null);
  };

  const enterReorderMode = () => {
    setReorderList([...reorderablePuzzleCategories]);
    setSelectedReorderIndex(null);
    setIsReorderMode(true);
  };

  const cancelReorderMode = () => {
    setReorderList([]);
    setSelectedReorderIndex(null);
    setIsReorderMode(false);
  };

  // Keyboard navigation for selected category in reorder mode
  const handleReorderKeyDown = useCallback((e: KeyboardEvent) => {
    if (!isReorderMode || selectedReorderIndex === null) return;
    const maxIndex = reorderList.length - 1;

    let targetIndex: number | null = null;
    if (e.key === 'ArrowLeft' && selectedReorderIndex > 0) {
      e.preventDefault();
      targetIndex = selectedReorderIndex - 1;
    } else if (e.key === 'ArrowRight' && selectedReorderIndex < maxIndex) {
      e.preventDefault();
      targetIndex = selectedReorderIndex + 1;
    } else if (e.key === 'ArrowUp' && selectedReorderIndex > 0) {
      e.preventDefault();
      targetIndex = Math.max(0, selectedReorderIndex - 2);
    } else if (e.key === 'ArrowDown' && selectedReorderIndex < maxIndex) {
      e.preventDefault();
      targetIndex = Math.min(maxIndex, selectedReorderIndex + 2);
    }

    if (targetIndex !== null) {
      const updated = [...reorderList];
      const [item] = updated.splice(selectedReorderIndex, 1);
      updated.splice(targetIndex, 0, item);
      setReorderList(updated);
      setSelectedReorderIndex(targetIndex);
      toast.info(`Moved to position ${targetIndex + 1}`);
    }
  }, [isReorderMode, selectedReorderIndex, reorderList]);

  useEffect(() => {
    if (isReorderMode) {
      window.addEventListener('keydown', handleReorderKeyDown);
      return () => window.removeEventListener('keydown', handleReorderKeyDown);
    }
  }, [isReorderMode, handleReorderKeyDown]);

  // Load custom categories from API (server-side – consistent for all users)
  const loadCustomCategories = async (): Promise<Array<{ id: string, name: string, description?: string, icon?: string }>> => {
    try {
      const response = await fetch(`${API_BASE_URL}/puzzle-categories`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (response.ok) {
        const data: Array<{ categoryId: string; name: string; description?: string; icon?: string }> =
          await response.json();
        const cats = data.map(c => ({
          id: c.categoryId,
          name: c.name,
          description: c.description,
          icon: c.icon
        }));
        setCustomCategories(cats);
        return cats;
      }
    } catch (error) {
      console.error('Failed to load custom categories');
    }
    return [];
  };

  // Execute preloaded move for current puzzle
  const executePreloadedMove = useCallback(() => {
    if (!currentPuzzle || !currentPuzzle.preloadedMove || !currentPuzzle.preloadedMove.trim()) {
      return;
    }

    console.log('Puzzle has preloaded move:', currentPuzzle.preloadedMove);
    if (practiceMode) setIsProcessingMove(true);
    const timer = setTimeout(() => {
      // The preloaded move is made by the OPPOSITE color of who's solving
      // If puzzle is "White to move", preloaded move is Black's move
      // So we need to flip the turn to execute it
      const fenParts = currentPuzzle.fen.split(' ');
      const currentTurn = fenParts[1]; // 'w' or 'b'
      const preloadedTurn = currentTurn === 'w' ? 'b' : 'w';
      fenParts[1] = preloadedTurn;
      const flippedFen = fenParts.join(' ');

      const gameCopy = new Chess(flippedFen);
      try {
        const move = gameCopy.move(currentPuzzle.preloadedMove!.trim());
        if (move) {
          console.log('Preloaded move executed successfully:', move.san);
          const from = move.from as Square;
          const to = move.to as Square;
          setGame(gameCopy);
          setLastMove({ from, to });
          setCurrentMoveIndex(0); // Keep at 0 - solution array doesn't include preloaded move
          setPreloadedMoveExecuted(true);
          playSound('move');

          const initialStep: HistoryStep = { fen: currentPuzzle.fen, label: 'Start position' };
          const preloadedStep: HistoryStep = {
            fen: gameCopy.fen(),
            san: move.san,
            from,
            to,
            label: `Opponent: ${move.san}`
          };
          setMoveHistory([initialStep, preloadedStep]);
          setHistoryIndex(1);

          toast.info(`Opponent played: ${move.san}`, {
            description: 'Now it\'s your turn!',
          });
        } else {
          console.error('Invalid preloaded move:', currentPuzzle.preloadedMove);
        }
        if (practiceMode) setIsProcessingMove(false);
      } catch (error) {
        console.error('Error executing preloaded move:', error);
        if (practiceMode) setIsProcessingMove(false);
      }
    }, 500); // 0.5 second delay

    return timer;
  }, [currentPuzzle, playSound, practiceMode]);

  // Reset puzzle state whenever current puzzle changes
  useEffect(() => {
    if (currentPuzzle?.isLocked) {
      setGame(new Chess());
      setSolved(false);
      setAttempts(0);
      setLastMove(null);
      setShowHint(false);
      setCurrentMoveIndex(0);
      setCurrentNodeId(null);
      setPreloadedMoveExecuted(false);
      setIsProcessingMove(false);
      setPracticeFollowingSolution(true);
      setPracticeOffSolutionMoveCount(0);
      setPracticeResetPromptDismissed(false);
      setPracticeResetWarningVisible(false);
      setShowPracticeMoveLimitDialog(false);
      setShowPracticeLossDialog(false);
      setMoveHistory([]);
      setHistoryIndex(0);
      setAdminAnalysisMode(true);
      setAdminModeSwitchStatus(null);
      setSolutionControlsOpenFor(null);
      setShownSolutionFor(null);
      return;
    }

    if (currentPuzzle) {
      const initialGame = new Chess(currentPuzzle.fen);
      setGame(initialGame);
      setSolved(false);
      setAttempts(0);
      setLastMove(null);
      setShowHint(false);
      setCurrentMoveIndex(0); // Critical: Reset move index for new puzzle
      setCurrentNodeId(null); // Reset tree traversal pointer
      setPreloadedMoveExecuted(false); // Reset preloaded move flag
      setIsProcessingMove(false);
      setPracticeFollowingSolution(true);
      setPracticeOffSolutionMoveCount(0);
      setPracticeResetPromptDismissed(false);
      setPracticeResetWarningVisible(false);
      setAdminAnalysisMode(true);
      setAdminModeSwitchStatus(null);
      setSolutionControlsOpenFor(null);
      setShownSolutionFor(null);

      const initialStep: HistoryStep = { fen: currentPuzzle.fen, label: 'Start position' };
      setMoveHistory([initialStep]);
      setHistoryIndex(0);

      // Set board orientation based on initial position - this stays fixed for entire puzzle
      // Student plays from the perspective of the side that needs to move initially
      setBoardOrientation(initialGame.turn() === 'w' ? 'white' : 'black');

      // Execute preloaded move if specified
      const timer = executePreloadedMove();
      if (!currentPuzzle.preloadedMove?.trim() && !practiceMode) {
        playSound('move');
      }

      return () => {
        if (timer) {
          clearTimeout(timer);
        }
      };
    }
  }, [currentPuzzle?._id, currentPuzzleIndex, executePreloadedMove, playSound, practiceMode]);

  const loadContentAccess = async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/my-content-access`, {
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      });
      if (!response.ok) throw new Error(`Failed to load content access (HTTP ${response.status})`);
      const access = await response.json();
      setContentAccess(access);
      setContentAccessLoadError(null);
    } catch (error) {
      console.error('Load content access error:', error);
      setContentAccessLoadError(error instanceof Error ? error.message : 'Failed to load content access');
    }
  };

  const loadPuzzles = async (cats: Array<{ id: string, name: string, description?: string, icon?: string }> = [], orderData: CategoryOrder[] = []) => {
    try {
      const accessQuery = practiceMode ? '?access=practice' : '';
      const response = await fetch(`${API_BASE_URL}/puzzles${accessQuery}`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (response.ok) {
        const puzzles: PuzzleData[] = await response.json();
        setHasPuzzles(puzzles.length > 0);

        // Count puzzles per category (including custom ones)
        const categoryCounts: { [key: string]: number } = {};
        const unlockedPuzzleCounts: { [key: string]: number } = {};
        puzzles.forEach(p => {
          if (p.isEnabled) {
            categoryCounts[p.category] = (categoryCounts[p.category] || 0) + 1;
            if (!p.isLocked) {
              unlockedPuzzleCounts[p.category] = (unlockedPuzzleCounts[p.category] || 0) + 1;
            }
          }
        });

        // Build custom category cards from the server-fetched list
        const customCategoryCards = cats.map((cat) => ({
          id: cat.id,
          name: cat.name,
          description: cat.description || 'Custom puzzle category',
          count: categoryCounts[cat.id] || 0,
          unlocked: (categoryCounts[cat.id] || 0) > 0,
          isLocked: !isAdmin && (categoryCounts[cat.id] || 0) > 0 &&
            (unlockedPuzzleCounts[cat.id] || 0) === 0,
          accessLimit: 0,
          icon: cat.icon || '🎯'
        }));

        // Update default categories with counts
        const updatedDefault = defaultCategories.map(cat => ({
          ...cat,
          count: categoryCounts[cat.id] || 0,
          unlocked: (categoryCounts[cat.id] || 0) > 0,
          isLocked: !isAdmin && (categoryCounts[cat.id] || 0) > 0 &&
            (unlockedPuzzleCounts[cat.id] || 0) === 0
        }));

        // Merge and apply admin-defined order
        let allCategories: PuzzleCategory[] = [...updatedDefault, ...customCategoryCards];
        if (orderData.length > 0) {
          const orderMap = new Map(orderData.map(o => [o.categoryId, o.order_index]));
          const settingsMap = new Map(orderData.map(o => [o.categoryId, o]));
          allCategories = allCategories.map(cat => ({
            ...cat,
            order_index: orderMap.has(cat.id) ? orderMap.get(cat.id) : 999,
            isEnabled: settingsMap.get(cat.id)?.isEnabled,
            allowedGroups: settingsMap.get(cat.id)?.allowedGroups?.map(String),
            groupsConfigured: settingsMap.get(cat.id)?.groupsConfigured
          }));
          allCategories.sort((a, b) => (a.order_index ?? 999) - (b.order_index ?? 999));
        }

        setPuzzleCategories(allCategories);
      }
    } catch (error) {
      console.error('Load puzzles error:', error);
    }
  };

  // Check if user has access to a category
  const hasAccessToCategory = (categoryId: string): boolean => {
    if (isAdmin) return true;
    if (!contentAccess) return false;
    const categoryAccess = practiceMode
      ? contentAccess.practiceWithAiAccess?.[categoryId]
      : contentAccess.puzzleAccess?.[categoryId];
    return categoryAccess?.enabled === true;
  };

  const getAccessLimit = (categoryId: string): number => {
    if (isAdmin) return 0;
    const categoryAccess = practiceMode
      ? contentAccess?.practiceWithAiAccess?.[categoryId]
      : contentAccess?.puzzleAccess?.[categoryId];
    return categoryAccess?.limit || 0;
  };

  const hasAnyPracticeAccess = isAdmin || Object.values(contentAccess?.practiceWithAiAccess || {})
    .some(access => access.enabled === true);

  const isCategoryVisibleToStudent = (category: PuzzleCategory): boolean => {
    if (category.isEnabled === false) return false;
    if (!category.groupsConfigured) return true;
    const studentGroupId = String((user as UserWithGroup | null)?.groupId || '');
    return !!studentGroupId &&
      (category.allowedGroups || []).map(String).includes(studentGroupId);
  };

  const updateCategoryVisibility = async (category: PuzzleCategory, updates: { isEnabled?: boolean; allowedGroups?: string[] }) => {
    try {
      const response = await fetch(`${API_BASE_URL}/puzzle-category-visibility/${category.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify(updates)
      });
      if (!response.ok) throw new Error('Update failed');
      const saved: CategoryOrder = await response.json();
      setPuzzleCategories(current => current.map(item => item.id === category.id
        ? {
            ...item,
            isEnabled: saved.isEnabled,
            allowedGroups: saved.allowedGroups?.map(String),
            groupsConfigured: saved.groupsConfigured
          }
        : item));
      toast.success('Puzzle theme visibility updated');
    } catch (error) {
      toast.error('Failed to update puzzle theme visibility');
    }
  };

  const loadCategoryPuzzles = async (category: string) => {
    setIsLoadingCategoryPuzzles(true);
    setCategoryPuzzleLoadError(null);
    try {
      const accessQuery = practiceMode ? '?access=practice' : '';
      const response = await fetch(`${API_BASE_URL}/puzzles/category/${category}${accessQuery}`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message || `Failed to load puzzles (HTTP ${response.status})`);
      }
      let puzzles: PuzzleData[] = await response.json();

      // The API returns only entitled puzzles and preserves their category position.
      puzzles = puzzles.map((puzzle, index) => ({
        ...puzzle,
        originalIndex: puzzle.originalIndex || index + 1
      }));

      // Ensure unlocked puzzles appear first for students
      if (!isAdmin) {
        puzzles = puzzles.sort((a, b) => {
          const aLocked = !!a.isLocked;
          const bLocked = !!b.isLocked;
          if (aLocked === bLocked) return 0;
          return aLocked ? 1 : -1; // unlocked (false) first
        });
      }

      setCategoryPuzzles(puzzles);
      if (puzzles.length > 0 && !puzzles[0].isLocked) {
        setGame(new Chess(puzzles[0].fen));
      }
    } catch (error) {
      console.error('Load category puzzles error:', error);
      setCategoryPuzzleLoadError(
        error instanceof Error ? error.message : 'Failed to load puzzles for this category.'
      );
    } finally {
      setIsLoadingCategoryPuzzles(false);
    }
  };

  /**
   * Puzzle Move Handler - Strict Sequential Validation
   * 
   * Implementation: The user plays their side's move, and the engine automatically plays the opponent's reply.
   * - User must play pre-recorded solution moves in exact sequence
   * - Wrong moves are rejected immediately with feedback
   * - After each correct user move, the opponent's next move is auto-played
   * - Applies to all puzzle categories: Mate in 1, Mate in 2, Mate in 3, Pins, Forks, Traps
   */

  /**
   * Checks whether the move played by the user satisfies the solution step.
   * Each solution step may contain comma-separated alternatives (e.g. "Ba3#,Ba4#").
   * For the final step of any mate-in-N category, any move that results in
   * checkmate is also accepted automatically.
   */
  const isMoveCorrect = (
    expectedStep: string,
    move: { san: string; from: string; to: string },
    gameAfterMove: Chess,
    isLastStep: boolean,
    isMateCategory: boolean
  ): boolean => {
    // Accept any checkmate move on the final step of a mate puzzle
    if (isLastStep && isMateCategory && gameAfterMove.isCheckmate()) {
      return true;
    }
    // Parse comma-separated alternatives and compare case-insensitively
    const alternatives = expectedStep.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const moveSanLower = move.san.toLowerCase();
    const fromTo = (move.from + move.to).toLowerCase();
    const toLower = move.to.toLowerCase();
    return alternatives.some(
      alt => moveSanLower === alt || fromTo === alt || toLower === alt
    );
  };

  // ── Tree traversal helpers ────────────────────────────────────────────────
  /** Get direct children of nodeId in tree */
  const treeChildren = (tree: MoveNode[], nodeId: string | null) =>
    tree.filter(n => n.parentId === nodeId);

  const requestPracticeResetDecision = useCallback(() => new Promise<boolean>(resolve => {
    practiceResetDecisionResolver.current = resolve;
    setShowPracticeResetDialog(true);
  }), []);

  const resolvePracticeResetDecision = useCallback((continueWithAI: boolean) => {
    setShowPracticeResetDialog(false);
    const resolve = practiceResetDecisionResolver.current;
    practiceResetDecisionResolver.current = null;
    resolve?.(continueWithAI);
  }, []);

  /** Check whether a played move matches a tree node (SAN or from+to) */
  const nodeMatchesMove = (
    nodeMove: string,
    move: { san: string; from: string; to: string }
  ): boolean => {
    const alts = nodeMove.split(',').map(s => s.trim().toLowerCase());
    const sanLower = move.san.toLowerCase();
    const fromTo = (move.from + move.to).toLowerCase();
    return alts.some(alt => sanLower === alt || fromTo === alt || move.to.toLowerCase() === alt);
  };

  const processPracticeMove = useCallback(async (
    gameAfterPlayerMove: Chess,
    playerMove: Move,
    previousFen: string,
    playerStep: HistoryStep
  ) => {
    if (!currentPuzzle) return;

    setIsProcessingMove(true);
    playSound('move');

    try {
      const completePractice = () => {
        setSolved(true);
        playSound('checkmate');
        toast.success(currentPuzzle.successMessage || 'Checkmate! Brilliant move! ♔', {
          description: 'You solved the puzzle!'
        });
        void recordPuzzleAttempt(
          currentPuzzle._id,
          currentPuzzle.name,
          selectedCategory || currentPuzzle.category,
          'passed',
          attempts + 1,
          crypto.randomUUID(),
          currentPuzzle.originalIndex || currentPuzzleIndex + 1,
          true
        );
      };
      const currentCategoryName =
        puzzleCategories.find(category => category.id === currentPuzzle.category)?.name ??
        currentPuzzle.category;
      const mateInMoves = getMateInMoveCount(currentCategoryName);
      let mateMoveLimitReached = false;
      let opponentMoveSan: string | null = null;
      let opponentNodeId: string | null = null;
      let followsSolution = practiceFollowingSolution;

      if (followsSolution && currentPuzzle.moveTree?.length) {
        const matchedNode = treeChildren(currentPuzzle.moveTree, currentNodeId)
          .find(node => nodeMatchesMove(node.move, playerMove));
        if (!matchedNode) {
          followsSolution = false;
        } else {
          const opponentNode = treeChildren(currentPuzzle.moveTree, matchedNode.id)[0];
          setCurrentNodeId(matchedNode.id);
          if (opponentNode) {
            opponentMoveSan = opponentNode.move.split(',')[0].trim();
            opponentNodeId = opponentNode.id;
          }
        }
      } else if (followsSolution) {
        const expectedMove = currentPuzzle.solution[currentMoveIndex];
        const isLastStep = currentMoveIndex + 1 >= currentPuzzle.solution.length;
        const isMateCategory = isMateInCategory(currentPuzzle.category);
        followsSolution = !!expectedMove && isMoveCorrect(
          expectedMove,
          playerMove,
          gameAfterPlayerMove,
          isLastStep,
          isMateCategory
        );
        if (followsSolution) {
          setCurrentMoveIndex(currentMoveIndex + 1);
          opponentMoveSan = currentPuzzle.solution[currentMoveIndex + 1]?.split(',')[0].trim() || null;
        }
      }

      if (!followsSolution) {
        setPracticeFollowingSolution(false);
        const nextOffSolutionMoveCount = practiceOffSolutionMoveCount + 1;
        setPracticeOffSolutionMoveCount(nextOffSolutionMoveCount);
        mateMoveLimitReached = mateInMoves !== null && nextOffSolutionMoveCount >= mateInMoves;
        if (mateInMoves === null && nextOffSolutionMoveCount >= 3 && !practiceResetPromptDismissed) {
          const continueWithAI = await requestPracticeResetDecision();
          if (!continueWithAI) return;
          setPracticeResetPromptDismissed(true);
          setPracticeResetWarningVisible(true);
        }
      }
      await delay(400);

      if (gameAfterPlayerMove.isGameOver()) {
        setMoveHistory(previous => {
          const nextHistory = [...previous, playerStep];
          setHistoryIndex(nextHistory.length - 1);
          return nextHistory;
        });
        if (followsSolution) completePractice();
        return;
      }

      if (followsSolution && !opponentMoveSan) {
        setMoveHistory(previous => {
          const nextHistory = [...previous, playerStep];
          setHistoryIndex(nextHistory.length - 1);
          return nextHistory;
        });
        completePractice();
        return;
      }

      const updatedGame = new Chess(gameAfterPlayerMove.fen());
      if (followsSolution && opponentMoveSan) {
        const opponentMove = updatedGame.move(opponentMoveSan);
        if (!opponentMove) throw new Error('The saved solution contains an invalid response move.');
        if (opponentNodeId) setCurrentNodeId(opponentNodeId);
        else setCurrentMoveIndex(currentMoveIndex + 2);
      } else {
        const bestMove = await getStockfishMove(gameAfterPlayerMove.fen());
        const uciMove = bestMove.match(/^([a-h][1-8])([a-h][1-8])([qrbn])?$/);
        if (!uciMove) throw new Error('Stockfish returned a move in an unsupported format.');
        const opponentMove = updatedGame.move({
          from: uciMove[1],
          to: uciMove[2],
          ...(uciMove[3] ? { promotion: uciMove[3] } : {})
        });
        if (!opponentMove) throw new Error('Stockfish returned an illegal response move.');
        setCurrentNodeId(null);
      }

      const playedMoves = updatedGame.history({ verbose: true });
      const opponentMove = playedMoves[playedMoves.length - 1];
      if (!opponentMove) throw new Error('The opponent response was not recorded.');
      const opponentFrom = opponentMove.from as Square;
      const opponentTo = opponentMove.to as Square;
      setGame(updatedGame);
      setLastMove({ from: opponentFrom, to: opponentTo });
      playSound('move');

      const opponentStep: HistoryStep = {
        fen: updatedGame.fen(),
        san: opponentMove.san,
        from: opponentFrom,
        to: opponentTo,
        label: `Opponent: ${opponentMove.san}`
      };
      setMoveHistory(previous => {
        const nextHistory = [...previous, playerStep, opponentStep];
        setHistoryIndex(nextHistory.length - 1);
        return nextHistory;
      });
      const savedLineCompleted = followsSolution && (
        currentPuzzle.moveTree?.length
          ? !!opponentNodeId && treeChildren(currentPuzzle.moveTree, opponentNodeId).length === 0
          : currentMoveIndex + 2 >= currentPuzzle.solution.length
      );
      const studentColor = boardOrientation === 'white' ? 'w' : 'b';
      const studentWasCheckmated =
        updatedGame.isCheckmate() && updatedGame.turn() === studentColor;
      if (studentWasCheckmated || mateMoveLimitReached) {
        await delay(1000);
        if (studentWasCheckmated) setShowPracticeLossDialog(true);
        else setShowPracticeMoveLimitDialog(true);
        return;
      }
      if (savedLineCompleted) completePractice();
    } catch (error) {
      console.error('Practice response error:', error);
      setGame(new Chess(previousFen));
      setCurrentNodeId(currentNodeId);
      setCurrentMoveIndex(currentMoveIndex);
      setPracticeFollowingSolution(practiceFollowingSolution);
      const previousStep = moveHistory[historyIndex];
      setLastMove(previousStep?.from && previousStep?.to
        ? { from: previousStep.from, to: previousStep.to }
        : null);
      toast.error(error instanceof Error ? error.message : 'Could not calculate the opponent response.');
    } finally {
      setIsProcessingMove(false);
    }
  }, [
    currentPuzzle,
    puzzleCategories,
    boardOrientation,
    attempts,
    currentPuzzleIndex,
    selectedCategory,
    currentMoveIndex,
    currentNodeId,
    historyIndex,
    moveHistory,
    practiceFollowingSolution,
    practiceOffSolutionMoveCount,
    practiceResetPromptDismissed,
    requestPracticeResetDecision,
    playSound,
    recordPuzzleAttempt
  ]);

  /**
   * Puzzle Move Handler - supports both tree-based and legacy flat-array solutions.
   */
  const handleMove = useCallback(
    (from: Square, to: Square): boolean => {
      const isAdminAnalysis = isAdmin && practiceMode && adminAnalysisMode;
      if (adminModeSwitchStatus?.startsWith('switching-')) return false;
      if ((solved && !isAdminAnalysis) || !currentPuzzle) return false;
      if (!isAdmin && currentPuzzle.isLocked) return false;
      if (isAdmin && practiceMode && preloadedMoveExecuted && historyIndex === 0) return false;
      const adminPlayerColor = boardOrientation === 'white' ? 'w' : 'b';
      if (isAdmin && practiceMode && !adminAnalysisMode && game.turn() !== adminPlayerColor) return false;

      const gameCopy = new Chess(game.fen());

      const moveVerbose = gameCopy.moves({ square: from, verbose: true }).find(m => m.to === to);
      if (moveVerbose && moveVerbose.promotion) {
        setPendingPromotion({ from, to, gameCopy });
        setShowPromotion(true);
        return false;
      }

      const move = gameCopy.move({ from, to });
      if (!move) return false;

      setGame(gameCopy);
      setLastMove({ from, to });
      if (isAdmin && practiceMode) setAdminModeSwitchStatus(null);

      const fromSq = from as Square;
      const toSq = to as Square;
      const playerStep: HistoryStep = {
        fen: gameCopy.fen(),
        san: move.san,
        from: fromSq,
        to: toSq,
        label: `Your move: ${move.san}`
      };

      if (isAdminAnalysis) {
        const nextHistory = [...moveHistory.slice(0, historyIndex + 1), playerStep];
        setMoveHistory(nextHistory);
        setHistoryIndex(nextHistory.length - 1);
        return true;
      }

      const newAttempts = attempts + 1;
      const attemptId = crypto.randomUUID();
      setAttempts(newAttempts);

      const categoryId = selectedCategory || '';
      const isMateCategory = isMateInCategory(currentPuzzle.category);
      const isLastFlatStep = currentMoveIndex + 1 >= currentPuzzle.solution.length;

      if (practiceMode) {
        void processPracticeMove(gameCopy, move, game.fen(), playerStep);
        return true;
      }

      // ── TREE-BASED SOLVING ────────────────────────────────────────────────
      if (currentPuzzle.moveTree && currentPuzzle.moveTree.length > 0) {
        const tree = currentPuzzle.moveTree;
        const validPlayerMoves = treeChildren(tree, currentNodeId);
        const matchedNode = validPlayerMoves.find(n => nodeMatchesMove(n.move, move));

        if (!matchedNode) {
          // Wrong move
          playSound('illegal');
          toast.error('Wrong move, try again', { description: 'Think carefully about the correct move.' });
          recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'failed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
          setTimeout(() => { setGame(new Chess(game.fen())); setLastMove(null); }, 300);
          return true;
        }

        // Correct move — advance tree pointer
        setCurrentNodeId(matchedNode.id);
        const opponentCandidates = treeChildren(tree, matchedNode.id);

        if (opponentCandidates.length === 0) {
          // No opponent reply → puzzle solved!
          setSolved(true);
          playSound('checkmate');
          toast.success(currentPuzzle.successMessage || 'Checkmate! Brilliant move! ♔', { description: 'You solved the puzzle!' });
          recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'passed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
          setMoveHistory(prev => {
            const nextHist = [...prev, playerStep];
            setHistoryIndex(nextHist.length - 1);
            return nextHist;
          });
        } else {
          // Auto-play opponent's reply (first child of matched node)
          playSound('move');
          const opponentNode = opponentCandidates[0];
          setTimeout(() => {
            const updatedGame = new Chess(gameCopy.fen());
            try {
              const oppMove = updatedGame.move(opponentNode.move.split(',')[0].trim());
              if (oppMove) {
                const oppFrom = oppMove.from as Square;
                const oppTo = oppMove.to as Square;
                setGame(updatedGame);
                setLastMove({ from: oppFrom, to: oppTo });
                setCurrentNodeId(opponentNode.id);
                playSound('move');
                const oppStep: HistoryStep = {
                  fen: updatedGame.fen(),
                  san: oppMove.san,
                  from: oppFrom,
                  to: oppTo,
                  label: `Opponent: ${oppMove.san}`
                };
                setMoveHistory(prev => {
                  const nextHist = [...prev, playerStep, oppStep];
                  setHistoryIndex(nextHist.length - 1);
                  return nextHist;
                });
                // Check if puzzle ends after opponent's reply
                const afterOpponent = treeChildren(tree, opponentNode.id);
                if (afterOpponent.length === 0) {
                  setSolved(true);
                  playSound('checkmate');
                  toast.success(currentPuzzle.successMessage || 'Checkmate! Brilliant move! ♔', { description: 'You solved the puzzle!' });
                  recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'passed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
                }
              }
            } catch (err) { console.error('Error playing opponent move:', err); }
          }, 500);
        }
        return true;
      }

      // ── LEGACY FLAT-ARRAY SOLVING (backward compat) ───────────────────────
      const expectedMove = currentPuzzle.solution[currentMoveIndex];
      const moveMatches = isMoveCorrect(expectedMove, move, gameCopy, isLastFlatStep, isMateCategory);

      if (!moveMatches) {
        playSound('illegal');
        toast.error('Wrong move, try again', { description: 'Think carefully about the correct move.' });
        recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'failed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
        setTimeout(() => { setGame(new Chess(game.fen())); setLastMove(null); }, 300);
        return true;
      }

      setCurrentMoveIndex(currentMoveIndex + 1);

      if (currentMoveIndex + 1 >= currentPuzzle.solution.length) {
        setSolved(true);
        playSound('checkmate');
        toast.success(currentPuzzle.successMessage || 'Checkmate! Brilliant move! ♔', { description: 'You solved the puzzle!' });
        recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'passed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
        setMoveHistory(prev => {
          const nextHist = [...prev, playerStep];
          setHistoryIndex(nextHist.length - 1);
          return nextHist;
        });
      } else {
        playSound('move');
        setTimeout(() => {
          const nextMoveRaw = currentPuzzle.solution[currentMoveIndex + 1];
          const nextMove = nextMoveRaw ? nextMoveRaw.split(',')[0].trim() : null;
          if (nextMove) {
            const updatedGame = new Chess(gameCopy.fen());
            try {
              const opponentMove = updatedGame.move(nextMove);
              if (opponentMove) {
                const oppFrom = opponentMove.from as Square;
                const oppTo = opponentMove.to as Square;
                setGame(updatedGame);
                setLastMove({ from: oppFrom, to: oppTo });
                setCurrentMoveIndex(currentMoveIndex + 2);
                playSound('move');
                const oppStep: HistoryStep = {
                  fen: updatedGame.fen(),
                  san: opponentMove.san,
                  from: oppFrom,
                  to: oppTo,
                  label: `Opponent: ${opponentMove.san}`
                };
                setMoveHistory(prev => {
                  const nextHist = [...prev, playerStep, oppStep];
                  setHistoryIndex(nextHist.length - 1);
                  return nextHist;
                });
                if (currentMoveIndex + 2 >= currentPuzzle.solution.length) {
                  setSolved(true);
                  playSound('checkmate');
                  toast.success(currentPuzzle.successMessage || 'Checkmate! Brilliant move! ♔', { description: 'You solved the puzzle!' });
                  recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'passed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
                }
              }
            } catch (err) { console.error('Error playing opponent move:', err); }
          }
        }, 500);
      }

      return true;
    },
    [game, solved, playSound, currentPuzzle, attempts, selectedCategory, recordPuzzleAttempt, currentMoveIndex, currentNodeId, currentPuzzleIndex, practiceMode, processPracticeMove, isAdmin, adminAnalysisMode, moveHistory, historyIndex, adminModeSwitchStatus, boardOrientation, preloadedMoveExecuted]
  );

  // Promotion modal state for puzzles
  const [showPromotion, setShowPromotion] = useState(false);
  const [pendingPromotion, setPendingPromotion] = useState<null | { from: Square; to: Square; gameCopy: Chess }>(null);

  const handlePromotionSelect = (piece: 'q' | 'r' | 'b' | 'n') => {
    if (!pendingPromotion || !currentPuzzle) return;
    if (adminModeSwitchStatus?.startsWith('switching-')) return;
    const isAdminAnalysis = isAdmin && practiceMode && adminAnalysisMode;
    const { from, to, gameCopy } = pendingPromotion;

    try {
      const mv = gameCopy.move({ from, to, promotion: piece });
      if (!mv) {
        toast.error('Invalid promotion move');
        setPendingPromotion(null);
        setShowPromotion(false);
        return;
      }

      setGame(gameCopy);
      setLastMove({ from, to });
      if (isAdmin && practiceMode) setAdminModeSwitchStatus(null);
      setPendingPromotion(null);
      setShowPromotion(false);

      const fromSq = from as Square;
      const toSq = to as Square;
      const playerStep: HistoryStep = {
        fen: gameCopy.fen(),
        san: mv.san,
        from: fromSq,
        to: toSq,
        label: `Your move: ${mv.san}`
      };

      if (isAdminAnalysis) {
        const nextHistory = [...moveHistory.slice(0, historyIndex + 1), playerStep];
        setMoveHistory(nextHistory);
        setHistoryIndex(nextHistory.length - 1);
        return;
      }

      const newAttempts = attempts + 1;
      const attemptId = crypto.randomUUID();
      setAttempts(newAttempts);
      const categoryId = selectedCategory || '';
      const isMateCategory = isMateInCategory(currentPuzzle.category);

      if (practiceMode) {
        void processPracticeMove(gameCopy, mv, game.fen(), playerStep);
        return;
      }

      // ── TREE-BASED SOLVING ────────────────────────────────────────────────
      if (currentPuzzle.moveTree && currentPuzzle.moveTree.length > 0) {
        const tree = currentPuzzle.moveTree;
        const validPlayerMoves = treeChildren(tree, currentNodeId);
        const matchedNode = validPlayerMoves.find(n => nodeMatchesMove(n.move, mv));

        if (!matchedNode) {
          playSound('illegal');
          toast.error('Wrong move, try again');
          recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'failed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
          setTimeout(() => { setGame(new Chess(game.fen())); setLastMove(null); }, 300);
          return;
        }

        setCurrentNodeId(matchedNode.id);
        const opponentCandidates = treeChildren(tree, matchedNode.id);

        if (opponentCandidates.length === 0) {
          setSolved(true);
          playSound('checkmate');
          toast.success(currentPuzzle.successMessage || 'Checkmate! Brilliant move! ♔');
          recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'passed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
          setMoveHistory(prev => {
            const nextHist = [...prev, playerStep];
            setHistoryIndex(nextHist.length - 1);
            return nextHist;
          });
        } else {
          playSound('move');
          const opponentNode = opponentCandidates[0];
          setTimeout(() => {
            const updatedGame = new Chess(gameCopy.fen());
            try {
              const oppMove = updatedGame.move(opponentNode.move.split(',')[0].trim());
              if (oppMove) {
                const oppFrom = oppMove.from as Square;
                const oppTo = oppMove.to as Square;
                setGame(updatedGame);
                setLastMove({ from: oppFrom, to: oppTo });
                setCurrentNodeId(opponentNode.id);
                playSound('move');
                const oppStep: HistoryStep = {
                  fen: updatedGame.fen(),
                  san: oppMove.san,
                  from: oppFrom,
                  to: oppTo,
                  label: `Opponent: ${oppMove.san}`
                };
                setMoveHistory(prev => {
                  const nextHist = [...prev, playerStep, oppStep];
                  setHistoryIndex(nextHist.length - 1);
                  return nextHist;
                });
                if (treeChildren(tree, opponentNode.id).length === 0) {
                  setSolved(true);
                  playSound('checkmate');
                  toast.success(currentPuzzle.successMessage || 'Checkmate! Brilliant move! ♔');
                  recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'passed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
                }
              }
            } catch (err) { console.error('Error playing opponent move:', err); }
          }, 500);
        }
        return;
      }

      // ── LEGACY FLAT-ARRAY SOLVING (backward compat) ───────────────────────
      const isLastStep = currentMoveIndex + 1 >= currentPuzzle.solution.length;
      const expectedMove = currentPuzzle.solution[currentMoveIndex];
      const moveMatches = isMoveCorrect(expectedMove, mv, gameCopy, isLastStep, isMateCategory);

      if (!moveMatches) {
        playSound('illegal');
        toast.error('Wrong move, try again');
        recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'failed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
        setTimeout(() => { setGame(new Chess(game.fen())); setLastMove(null); }, 300);
        return;
      }

      setCurrentMoveIndex(currentMoveIndex + 1);
      if (currentMoveIndex + 1 >= currentPuzzle.solution.length) {
        setSolved(true);
        playSound('checkmate');
        toast.success(currentPuzzle.successMessage || 'Checkmate! Brilliant move! ♔');
        recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'passed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
        setMoveHistory(prev => {
          const nextHist = [...prev, playerStep];
          setHistoryIndex(nextHist.length - 1);
          return nextHist;
        });
      } else {
        playSound('move');
        setTimeout(() => {
          const nextMoveRaw = currentPuzzle.solution[currentMoveIndex + 1];
          const nextMove = nextMoveRaw ? nextMoveRaw.split(',')[0].trim() : null;
          if (nextMove) {
            const updatedGame = new Chess(gameCopy.fen());
            try {
              const opponentMove = updatedGame.move(nextMove);
              if (opponentMove) {
                const oppFrom = opponentMove.from as Square;
                const oppTo = opponentMove.to as Square;
                setGame(updatedGame);
                setLastMove({ from: oppFrom, to: oppTo });
                setCurrentMoveIndex(currentMoveIndex + 2);
                playSound('move');
                const oppStep: HistoryStep = {
                  fen: updatedGame.fen(),
                  san: opponentMove.san,
                  from: oppFrom,
                  to: oppTo,
                  label: `Opponent: ${opponentMove.san}`
                };
                setMoveHistory(prev => {
                  const nextHist = [...prev, playerStep, oppStep];
                  setHistoryIndex(nextHist.length - 1);
                  return nextHist;
                });
                if (currentMoveIndex + 2 >= currentPuzzle.solution.length) {
                  setSolved(true);
                  playSound('checkmate');
                  toast.success(currentPuzzle.successMessage || 'Checkmate! Brilliant move! ♔');
                  recordPuzzleAttempt(currentPuzzle._id, currentPuzzle.name, categoryId, 'passed', newAttempts, attemptId, currentPuzzle.originalIndex || currentPuzzleIndex + 1);
                }
              }
            } catch (err) { console.error('Error playing opponent move:', err); }
          }
        }, 500);
      }
    } catch (err) {
      toast.error('Invalid promotion move');
    }

    setPendingPromotion(null);
    setShowPromotion(false);
  };

  const resetPuzzle = () => {
    if (currentPuzzle) {
      setGame(new Chess(currentPuzzle.fen));
      const initialStep: HistoryStep = { fen: currentPuzzle.fen, label: 'Start position' };
      setMoveHistory([initialStep]);
      setHistoryIndex(0);
    }
    setSolved(false);
    setAttempts(0);
    setLastMove(null);
    setShowHint(false);
    setCurrentMoveIndex(0); // Reset move index
    setCurrentNodeId(null); // Reset tree traversal pointer
    setPreloadedMoveExecuted(false); // Reset preloaded move flag
    setIsProcessingMove(false);
    setPracticeFollowingSolution(true);
    setPracticeOffSolutionMoveCount(0);
    setPracticeResetPromptDismissed(false);
    setPracticeResetWarningVisible(false);
    setShowPracticeMoveLimitDialog(false);
    setShowPracticeLossDialog(false);

    // Execute preloaded move again on reattempt
    executePreloadedMove();
  };

  const handleAdminAnalysisModeChange = async (enabled: boolean) => {
    if (!isAdmin || !practiceMode || enabled === adminAnalysisMode || adminModeSwitchStatus?.startsWith('switching-')) return;

    setAdminModeSwitchStatus(enabled ? 'switching-analysis' : 'switching-ai');
    resetPuzzle();
    setIsProcessingMove(true);

    await delay(600);
    setAdminAnalysisMode(enabled);
    setIsProcessingMove(false);
    setAdminModeSwitchStatus(enabled ? 'switched-analysis' : 'switched-ai');
  };

  // Move Navigation Handlers for students (only navigates moves already made)
  const handleBackMove = useCallback(() => {
    if (historyIndex <= 0 || moveHistory.length === 0) return;
    const prevIdx = historyIndex - 1;
    setHistoryIndex(prevIdx);
    const step = moveHistory[prevIdx];
    setGame(new Chess(step.fen));
    setLastMove(step.from && step.to ? { from: step.from, to: step.to } : null);
    playSound('move');
  }, [historyIndex, moveHistory, playSound]);

  const handleNextMove = useCallback(() => {
    // Only advance through moves already recorded in history (never reveals solution)
    if (historyIndex < moveHistory.length - 1) {
      const nextIdx = historyIndex + 1;
      setHistoryIndex(nextIdx);
      const step = moveHistory[nextIdx];
      setGame(new Chess(step.fen));
      setLastMove(step.from && step.to ? { from: step.from, to: step.to } : null);
      playSound('move');
    }
  }, [historyIndex, moveHistory, playSound]);

  const handlePreloadedMoveTap = useCallback((_square: Square) => {
    if (
      !isAdmin ||
      !practiceMode ||
      !adminAnalysisMode ||
      !currentPuzzle?.preloadedMove?.trim() ||
      historyIndex !== 0 ||
      !moveHistory[1]
    ) {
      return false;
    }

    handleNextMove();
    return true;
  }, [adminAnalysisMode, currentPuzzle?.preloadedMove, handleNextMove, historyIndex, isAdmin, moveHistory, practiceMode]);

  // Keyboard listener for Left and Right arrow keys (for laptop/keyboard users)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't trigger if user is typing in an input, textarea, select, or contenteditable
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      // Don't trigger if reorder mode is active or promotion dialog is open
      if (isReorderMode || showPromotion) {
        return;
      }

      // Only handle when viewing a puzzle
      if (!currentPuzzle) return;

      if (e.key === 'ArrowLeft') {
        if (historyIndex > 0) {
          e.preventDefault();
          handleBackMove();
        }
      } else if (e.key === 'ArrowRight') {
        if (historyIndex < moveHistory.length - 1) {
          e.preventDefault();
          handleNextMove();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentPuzzle, isReorderMode, showPromotion, historyIndex, moveHistory, handleBackMove, handleNextMove]);

  const nextPuzzle = () => {
    if (currentPuzzleIndex < categoryPuzzles.length - 1) {
      const nextP = categoryPuzzles[currentPuzzleIndex + 1];
      if (!isAdmin && nextP.isLocked) {
        toast.error('Puzzle Locked', {
          description: 'This puzzle is locked. Contact your instructor to unlock more puzzles.',
          icon: <Lock className="w-4 h-4" />,
        });
        return;
      }
      setCurrentPuzzleIndex(prev => prev + 1);
      setGame(new Chess(nextP.fen));
      setSolved(false);
      setAttempts(0);
      setLastMove(null);
      setShowHint(false);
      setCurrentMoveIndex(0); // Reset move index for new puzzle
    } else {
      toast.info('You completed all puzzles in this category!');
    }
  };

  const handleCategoryClick = async (category: PuzzleCategory) => {
    if (category.count === 0 && !isAdmin) {
      toast.info('No puzzles available in this category yet', {
        icon: <Lock className="w-4 h-4" />,
      });
      return;
    }
    setSelectedCategory(category.id);
    setCurrentPuzzleIndex(0);
    setCategoryPuzzles([]);
    await loadCategoryPuzzles(category.id);
    resetPuzzle();
  };

  const handlePuzzleSelect = (index: number) => {
    const puzzle = categoryPuzzles[index];
    if (puzzle.isLocked && !isAdmin) {
      toast.error('Puzzle Locked', {
        description: 'This puzzle is locked. Contact your instructor to unlock more puzzles.',
        icon: <Lock className="w-4 h-4" />,
      });
      return;
    }
    setCurrentPuzzleIndex(index);
    setGame(new Chess(puzzle.fen));
    setSolved(false);
    setAttempts(0);
    setLastMove(null);
    setShowHint(false);
  };

  return (
    <AppLayout compactTopPadding={practiceMode}>
      <div className="animate-fade-in">
        {/* Compact Header */}
        <div className="flex items-center justify-between mb-3">
          <div>
            <h1 className="font-serif text-xl md:text-2xl font-bold text-foreground">
              {practiceMode ? 'Puzzles with AI' : 'Puzzles'}
            </h1>
            <p className="text-xs text-muted-foreground hidden md:block">
              {practiceMode
                ? 'Solve chess puzzles and play against AI to understand your moves'
                : 'Sharpen your tactics with carefully selected puzzles'}
            </p>
          </div>
          {isAdmin && !selectedCategory && (
            <div className="flex gap-2">
              {!isReorderMode ? (
                <Button size="sm" variant="outline" onClick={enterReorderMode}>
                  <GripVertical className="w-4 h-4 mr-1" />
                  Reorder
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="outline" onClick={cancelReorderMode} disabled={savingOrder}>
                    <X className="w-4 h-4 mr-1" />
                    Cancel
                  </Button>
                  <Button size="sm" onClick={() => saveCategoryOrder(reorderList)} disabled={savingOrder}>
                    <Save className="w-4 h-4 mr-1" />
                    {savingOrder ? 'Saving...' : 'Save Order'}
                  </Button>
                </>
              )}
              {!isReorderMode && (
                <Button size="sm" onClick={() => navigate('/puzzle-manager')}>
                  <Plus className="w-4 h-4 mr-1" />
                  {hasPuzzles ? 'Create' : 'Add'}
                </Button>
              )}
            </div>
          )}
        </div>

        {practiceMode && !isAdmin && !isInitializing &&
          (contentAccessLoadError || !hasAnyPracticeAccess) ? (
          <div className="rounded-lg border p-6 text-center" role={contentAccessLoadError ? 'alert' : 'status'}>
            <p className="font-medium">
              {contentAccessLoadError
                ? 'Puzzles with AI access could not be verified.'
                : 'Your coach has not enabled Puzzles with AI access.'}
            </p>
            {contentAccessLoadError && (
              <p className="mt-2 text-sm text-muted-foreground">{contentAccessLoadError}</p>
            )}
          </div>
        ) : !selectedCategory ? (
          /* Category Grid */
          <div className="pb-4">
            {isInitializing ? (
              <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="card-premium p-5 animate-pulse">
                    <div className="flex items-start justify-between mb-3">
                      <div className="w-9 h-9 bg-muted rounded-md" />
                      <div className="w-5 h-5 bg-muted rounded" />
                    </div>
                    <div className="h-5 bg-muted rounded w-2/3 mb-2" />
                    <div className="h-3 bg-muted rounded w-full mb-1" />
                    <div className="h-3 bg-muted rounded w-4/5 mb-4" />
                    <div className="h-4 bg-muted rounded w-1/3" />
                  </div>
                ))}
              </div>
            ) : isReorderMode ? (
              /* Admin Reorder Mode - Bubble/Pill style, live drag like puzzle rearrange */
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  Drag categories or tap to select and use arrow keys to move.
                  This sets the default display order for all users.
                </p>
                <div className="flex flex-wrap gap-3 p-4 bg-muted/30 rounded-lg min-h-[120px]">
                  {reorderList.map((category, index) => {
                    const isDragging = dragIndex === index;
                    const isSelected = selectedReorderIndex === index;
                    return (
                      <div
                        key={category.id}
                        draggable
                        onDragStart={() => handleDragStart(index)}
                        onDragOver={(e) => handleDragOver(e, index)}
                        onDragEnd={handleDragEnd}
                        onClick={() => setSelectedReorderIndex(isSelected ? null : index)}
                        title={`${category.name} — click to select, then use arrow keys to move`}
                        className={`
                          px-4 py-2.5 rounded-full cursor-move
                          flex items-center gap-2
                          transition-all duration-200 ease-in-out
                          hover:scale-105 hover:shadow-lg
                          border-2
                          ${isDragging ? 'opacity-40 scale-90 shadow-2xl' : 'opacity-100'}
                          ${isSelected
                            ? 'ring-4 ring-primary ring-offset-2 scale-105 border-primary bg-primary text-primary-foreground'
                            : 'bg-card border-border text-foreground hover:border-primary/60'
                          }
                        `}
                        style={{ transform: isDragging ? 'rotate(2deg)' : 'rotate(0deg)' }}
                      >
                        <GripVertical className="w-4 h-4 opacity-50 flex-shrink-0" />
                        <span className="text-lg flex-shrink-0">{category.icon}</span>
                        <span className="font-medium text-sm whitespace-nowrap">{category.name}</span>
                        <span className={`text-xs px-2 py-0.5 rounded flex-shrink-0 ${isSelected ? 'bg-primary-foreground/20 text-primary-foreground' : 'bg-muted text-muted-foreground'}`}>
                          <PuzzleIcon className="w-3 h-3 inline mr-0.5" />
                          {category.count}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : isAdmin && !hasPuzzles ? (
              <div className="text-center py-12">
                <p className="text-muted-foreground">No content in {practiceMode ? 'Puzzles with AI' : 'Puzzles'}. Click the + Add button to add content.</p>
              </div>
            ) : (
              <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                {[...puzzleCategories]
                  .filter(category => user?.role === 'superadmin' || category.count > 0)
                  .sort((a, b) => {
                  // Hybrid sorting for students: unlocked first, locked second
                  // Within each group, preserve admin-defined order (order_index)
                  if (isAdmin) return 0; // admins: preserve admin-defined order as-is
                  const aLocked = !hasAccessToCategory(a.id) || !!a.isLocked || (a.count === 0);
                  const bLocked = !hasAccessToCategory(b.id) || !!b.isLocked || (b.count === 0);
                  if (aLocked !== bLocked) return aLocked ? 1 : -1; // unlocked first
                  // Within same lock group, preserve admin order
                  return (a.order_index ?? 999) - (b.order_index ?? 999);
                  })
                  .filter(category =>
                    isAdmin ||
                    (isCategoryVisibleToStudent(category) &&
                      (!practiceMode || contentAccess?.practiceWithAiAccess?.[category.id]?.hidden !== true))
                  )
                  .map((category) => {
                  const isAccessLocked = !isAdmin && (!hasAccessToCategory(category.id) || category.isLocked);
                  const isEmptyLocked = category.count === 0 && !isAdmin;
                  const isLocked = isAccessLocked || isEmptyLocked;
                  const accessLimit = getAccessLimit(category.id);

                  return (
                    <div
                      key={category.id}
                      onClick={() => handleCategoryClick(category)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') handleCategoryClick(category);
                      }}
                      role="button"
                      tabIndex={0}
                      className="card-premium p-5 text-left group relative cursor-pointer"
                    >
                      {/* Locked Badge - Top Right Corner */}
                      {isAccessLocked && (
                        <div className="absolute top-3 right-3 z-10 flex items-center gap-1 px-2 py-1 bg-destructive/90 text-destructive-foreground rounded-md text-xs font-medium shadow-sm">
                          <Lock className="w-3 h-3" />
                          Locked
                        </div>
                      )}

                      <div className="flex items-start justify-between mb-3">
                        <span className="text-3xl">{category.icon}</span>
                        <div className="flex items-center gap-2" onClick={(event) => event.stopPropagation()}>
                          {isAdmin && (
                            <div className="flex flex-col items-end gap-2">
                              <div className="flex items-center gap-2 text-xs font-medium">
                                <span>{category.isEnabled === false ? 'Hidden' : 'Visible'}</span>
                                <Switch
                                  checked={category.isEnabled !== false}
                                  onCheckedChange={(checked) => updateCategoryVisibility(category, {
                                    isEnabled: checked,
                                    allowedGroups: checked
                                      ? groups.map(group => group._id)
                                      : (category.allowedGroups || groups.map(group => group._id))
                                  })}
                                />
                              </div>
                              {category.isEnabled !== false && groups.length > 0 && (
                                <div className="flex flex-wrap justify-end gap-x-2 gap-y-1">
                                  {groups.map(group => {
                                    const allowedGroups = category.groupsConfigured
                                      ? (category.allowedGroups || [])
                                      : groups.map(item => item._id);
                                    return (
                                      <label key={group._id} className="flex items-center gap-1 text-xs" onClick={(event) => event.stopPropagation()}>
                                        <Checkbox
                                          checked={allowedGroups.includes(group._id)}
                                          onCheckedChange={(checked) => updateCategoryVisibility(category, {
                                            allowedGroups: checked
                                              ? [...allowedGroups, group._id]
                                              : allowedGroups.filter(id => id !== group._id)
                                          })}
                                        />
                                        {group.name}
                                      </label>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                          {isLocked ? <Lock className="w-5 h-5 text-muted-foreground" /> : <ArrowRight className="w-5 h-5 text-muted-foreground group-hover:text-primary group-hover:translate-x-1 transition-all" />}
                        </div>
                      </div>
                      <h3 className="font-serif text-lg font-semibold text-foreground mb-1">
                        {category.name}
                      </h3>
                      <p className="text-sm text-muted-foreground mb-3">
                        {category.description}
                      </p>
                      <div className="flex items-center gap-2 text-sm">
                        <PuzzleIcon className="w-4 h-4 text-primary" />
                        <span className="text-muted-foreground">Puzzles</span>
                      </div>
                      {/* Show access info */}
                      {!isAdmin && hasAccessToCategory(category.id) && (
                        <div className="mt-2">
                          {(() => {
                            const accessCfg = practiceMode
                              ? contentAccess?.practiceWithAiAccess?.[category.id]
                              : contentAccess?.puzzleAccess?.[category.id];
                            const cfgHasRange = accessCfg?.rangeStart && accessCfg?.rangeEnd && accessCfg.rangeEnd >= accessCfg.rangeStart;
                            const cfgHasSpecific = accessCfg?.specificPuzzles && accessCfg.specificPuzzles.length > 0;
                            if (cfgHasRange || cfgHasSpecific) {
                              const numSet = new Set<number>();
                              if (cfgHasRange) {
                                for (let i = accessCfg!.rangeStart!; i <= accessCfg!.rangeEnd!; i++) numSet.add(i);
                              }
                              if (cfgHasSpecific) {
                                for (const n of accessCfg!.specificPuzzles!) numSet.add(n);
                              }
                              const combined = Array.from(numSet).sort((a, b) => a - b);
                              // For students we avoid showing explicit puzzle numbers
                              if (user?.role === 'student') {
                                return (
                                  <div className="inline-flex items-center gap-1 px-2 py-0.5 bg-purple-500/20 text-purple-700 dark:text-purple-300 rounded-full text-xs">
                                    <ShieldOff className="w-3 h-3" />
                                    Unlocked
                                  </div>
                                );
                              }

                              return (
                                <div className="inline-flex items-center gap-1 px-2 py-0.5 bg-purple-500/20 text-purple-700 dark:text-purple-300 rounded-full text-xs">
                                  <ShieldOff className="w-3 h-3" />
                                  #{combined.join(', #')} unlocked
                                </div>
                              );
                            } else if (accessLimit === 0) {
                              return (
                                <div className="inline-flex items-center gap-1 px-2 py-0.5 bg-success/20 text-success rounded-full text-xs">
                                  ✓ Full access
                                </div>
                              );
                            } else if (accessLimit > 0) {
                              return (
                                <div className="inline-flex items-center gap-1 px-2 py-0.5 bg-warning/20 text-warning-foreground rounded-full text-xs">
                                  <ShieldOff className="w-3 h-3" />
                                  First {accessLimit} unlocked
                                </div>
                              );
                            }
                            return null;
                          })()}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : isLoadingCategoryPuzzles ? (
          <div className="flex flex-col items-center justify-center py-12 text-muted-foreground" role="status">
            <Loader2 className="mb-3 h-6 w-6 animate-spin" />
            <p>Loading puzzles...</p>
          </div>
        ) : categoryPuzzleLoadError ? (
          <div className="text-center py-12">
            <p className="text-destructive mb-4">{categoryPuzzleLoadError}</p>
            <button
              onClick={() => selectedCategory && loadCategoryPuzzles(selectedCategory)}
              className="text-primary hover:underline"
            >
              Try again
            </button>
          </div>
        ) : categoryPuzzles.length === 0 ? (
          <div className="text-center py-12">
            <p className="text-muted-foreground mb-4">No puzzles in this category yet.</p>
            <button
              onClick={() => setSelectedCategory(null)}
              className="text-primary hover:underline"
            >
              ← Back to categories
            </button>
          </div>
        ) : (
          /* Puzzle View - Normal Scrolling */
          <div className="space-y-3">
            {/* Top Bar - Back & Puzzle Selector */}
            <div className="flex flex-col md:flex-row md:items-center gap-2 md:gap-4">
              <button
                onClick={() => setSelectedCategory(null)}
                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors flex-shrink-0"
              >
                ← Back
              </button>

              {/* Puzzle Selector - Horizontal Scroll */}
              <div className="flex-1 overflow-x-auto">
                <div className="flex gap-2 pb-1">
                  {categoryPuzzles.map((puzzle, index) => (
                    <div key={puzzle._id} className="flex flex-shrink-0 items-center gap-1">
                      <button
                        onClick={() => handlePuzzleSelect(index)}
                        disabled={adminModeSwitchStatus?.startsWith('switching-')}
                        className={`
                        px-3 py-1.5 rounded-lg text-xs font-medium transition-all relative whitespace-nowrap flex-shrink-0
                        ${currentPuzzleIndex === index
                          ? 'bg-primary text-primary-foreground'
                          : puzzle.isLocked
                            ? 'bg-secondary/50 text-secondary-foreground'
                            : 'bg-secondary hover:bg-secondary/80 text-secondary-foreground'
                        }
                        `}
                      >
                        {puzzle.isLocked && <Lock className="w-2.5 h-2.5 inline mr-1" />}
                        #{puzzle.originalIndex || index + 1}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {getPuzzleDisplayNumber(currentPuzzle, currentPuzzleIndex)}
              </span>
              {isAdmin && practiceMode && currentPuzzle && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      const isOpen = solutionControlsOpenFor === currentPuzzle._id;
                      setSolutionControlsOpenFor(isOpen ? null : currentPuzzle._id);
                      if (isOpen) setShownSolutionFor(null);
                    }}
                    className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    aria-label={`${solutionControlsOpenFor === currentPuzzle._id ? 'Hide' : 'Show'} solution controls for puzzle ${getPuzzleDisplayNumber(currentPuzzle, currentPuzzleIndex)}`}
                    title={solutionControlsOpenFor === currentPuzzle._id ? 'Hide solution controls' : 'Reveal solution controls'}
                  >
                    {solutionControlsOpenFor === currentPuzzle._id
                      ? <Eye className="h-3.5 w-3.5" />
                      : <EyeOff className="h-3.5 w-3.5" />}
                  </button>
                  {solutionControlsOpenFor === currentPuzzle._id && (
                    <button
                      type="button"
                      onClick={() => setShownSolutionFor(shownSolutionFor === currentPuzzle._id ? null : currentPuzzle._id)}
                      className="rounded border px-2 py-1 text-xs font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      aria-pressed={shownSolutionFor === currentPuzzle._id}
                    >
                      SOL
                    </button>
                  )}
                </div>
              )}
            </div>
            {isAdmin && practiceMode && shownSolutionFor === currentPuzzle?._id && currentPuzzle && (
              <div className="rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-sm" role="status">
                <span className="font-semibold">Solution: </span>
                <span className="font-mono">{getPuzzleSolutionLine(currentPuzzle) || 'No solution line available.'}</span>
              </div>
            )}

            {/* Main Content Area - 2 Column on Desktop, Stack on Mobile */}
            <div className="grid md:grid-cols-[1fr,300px] gap-4">
              {/* Board Area */}
              <div className="relative flex items-center justify-center">
                <div className="w-full max-w-2xl">
                  {practiceMode && (
                    <div className="flex h-12 flex-col items-center justify-center md:hidden" aria-live="polite">
                      {practiceResetWarningVisible && (
                        <p className="text-center text-sm font-medium text-foreground" role="status">
                          You are doing this puzzle in wrong way, please reset.
                        </p>
                      )}
                      {isProcessingMove && (
                        <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Opponent is thinking...</span>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="relative aspect-square w-full">
                    {currentPuzzle?.isLocked && (
                      <div className="absolute inset-0 z-10 flex flex-col items-center justify-center rounded-xl bg-background/90 backdrop-blur-sm">
                        <Lock className="mb-2 h-10 w-10 text-muted-foreground" />
                        <span className="text-sm font-medium text-foreground">Puzzle Locked</span>
                      </div>
                    )}
                    <ChessBoard
                      game={game}
                      onMove={handleMove}
                      orientation={boardOrientation}
                      interactive={(!solved || (isAdmin && practiceMode && adminAnalysisMode))
                        && !isProcessingMove
                        && !currentPuzzle?.isLocked
                        && (historyIndex === moveHistory.length - 1 || (isAdmin && practiceMode && adminAnalysisMode))}
                      lastMove={lastMove}
                      suppressIllegalSound={practiceMode}
                      annotationsEnabled={isAdmin && practiceMode && adminAnalysisMode}
                      pieceDraggingEnabled={!isAdmin || !practiceMode || !adminAnalysisMode}
                      selectableColor={isAdmin && practiceMode && !adminAnalysisMode
                        ? boardOrientation === 'white' ? 'w' : 'b'
                        : undefined}
                      annotationKey={currentPuzzleId}
                      pieceSelectionEnabled={!(isAdmin && practiceMode && preloadedMoveExecuted && historyIndex === 0)}
                      onSquareTap={handlePreloadedMoveTap}
                    />
                  </div>
                  <PromotionDialog
                    open={showPromotion}
                    onOpenChange={setShowPromotion}
                    onSelect={handlePromotionSelect}
                    color={(pendingPromotion && pendingPromotion.gameCopy.get(pendingPromotion.from)?.color) as 'w' | 'b' | undefined}
                  />
                  {practiceMode && (
                    <AlertDialog
                      open={showPracticeResetDialog}
                      onOpenChange={open => {
                        if (!open) resolvePracticeResetDecision(true);
                      }}
                    >
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Reset this puzzle?</AlertDialogTitle>
                          <AlertDialogDescription>
                            You are doing this puzzle in wrong way, please reset.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogAction
                            onClick={() => {
                              resolvePracticeResetDecision(false);
                              resetPuzzle();
                            }}
                          >
                            Yes, reset the puzzle
                          </AlertDialogAction>
                          <AlertDialogCancel onClick={() => resolvePracticeResetDecision(true)}>
                            No, continue with AI
                          </AlertDialogCancel>

                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                  {practiceMode && (
                    <AlertDialog
                      open={showPracticeMoveLimitDialog}
                      onOpenChange={setShowPracticeMoveLimitDialog}
                    >
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>You're out of moves! Opponent king escapes.</AlertDialogTitle>
                          <AlertDialogDescription>
                            Reset the puzzle to try again.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogAction
                            className="bg-primary text-primary-foreground hover:bg-primary/90 focus:ring-primary"
                            onClick={resetPuzzle}
                          >
                            Reset Puzzle
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                  {practiceMode && (
                    <AlertDialog
                      open={showPracticeLossDialog}
                      onOpenChange={setShowPracticeLossDialog}
                    >
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>The AI checkmated you</AlertDialogTitle>
                          <AlertDialogDescription>
                            The AI has checkmated you !!!♟️ This puzzle is not completed. Reset the puzzle and try again.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogAction
                            className="bg-primary text-primary-foreground hover:bg-primary/90 focus:ring-primary"
                            onClick={resetPuzzle}
                          >
                            Reset puzzle
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </div>
              </div>

              {/* Side Panel - Controls */}
              <div className="flex flex-col gap-3">
                {/* Preloaded Move Info - Show if puzzle has preloaded move and it hasn't been executed yet */}
                {!practiceMode && currentPuzzle?.preloadedMove && !preloadedMoveExecuted && (
                  <div className="card-premium p-3 bg-blue-50 border border-blue-200">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded-full bg-blue-500 flex items-center justify-center animate-pulse">
                        <span className="text-white text-xs font-bold">⏱</span>
                      </div>
                      <div className="text-xs">
                        <p className="font-semibold text-blue-900">Opponent is thinking...</p>
                        <p className="text-blue-700">Watch the position carefully</p>
                      </div>
                    </div>
                  </div>
                )}

                {practiceMode && isProcessingMove && (
                  <div className="hidden card-premium items-center justify-center gap-2 p-3 text-sm text-muted-foreground md:flex" role="status" aria-live="polite">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Opponent is thinking...</span>
                  </div>
                )}

                {/* Status Card */}
                <div className="card-premium p-3">
                  <div className="flex items-center gap-2 mb-3">
                    {solved ? (
                      <>
                        <div className="w-8 h-8 rounded-full bg-success/20 flex items-center justify-center flex-shrink-0">
                          <CheckCircle className="w-4 h-4 text-success" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-success">Solved!</p>
                          <p className="text-xs text-muted-foreground">
                            {attempts} {attempts === 1 ? 'attempt' : 'attempts'}
                          </p>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="w-8 h-8 rounded-full bg-primary/20 flex items-center justify-center flex-shrink-0">
                          <PuzzleIcon className="w-4 h-4 text-primary" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-foreground">
                            {game.turn() === 'w' ? 'White' : 'Black'} to move
                          </p>
                          <p className="text-xs text-muted-foreground">Find the best move</p>
                        </div>
                      </>
                    )}
                    {/* Admin quick-edit button for current puzzle */}
                    {isAdmin && currentPuzzle && (
                      <div className="ml-auto">
                        <Button size="sm" variant="ghost" onClick={() => navigate('/puzzle-manager', { state: { editPuzzleId: currentPuzzle._id } })}>
                          <Edit3 className="w-4 h-4" />
                        </Button>
                      </div>
                    )}
                  </div>
                  {practiceMode && !isAdmin && currentPuzzle && (
                    <p className={`mb-3 text-xs font-medium ${
                      solved || completedPuzzleIds.has(currentPuzzle._id)
                        ? 'text-success'
                        : puzzleProgressError
                          ? 'text-muted-foreground'
                          : 'text-destructive'
                    }`} role="status">
                      {solved || completedPuzzleIds.has(currentPuzzle._id)
                        ? 'Completed'
                        : !puzzleProgressLoaded
                          ? 'Checking completion status...'
                          : puzzleProgressError
                            ? 'Completion status unavailable'
                            : 'Not completed'}
                    </p>
                  )}

                  {/* Action Buttons */}
                  <div className="flex flex-col gap-2">
                    {!solved && (
                      <button
                        onClick={() => setShowHint(true)}
                        className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-800 hover:bg-amber-500/25 dark:border-amber-400/40 dark:text-amber-200 dark:hover:bg-amber-400/20 transition-colors text-sm font-medium"
                      >
                        <Lightbulb className="w-4 h-4" />
                        Hint
                      </button>
                    )}

                    {/* Hint Message - Between Hint and Reset */}
                    {showHint && !solved && currentPuzzle && (
                      <div className="p-2 bg-amber-500/10 border border-amber-500/30 rounded-lg dark:border-amber-400/30">
                        <div className="flex gap-2 text-xs text-amber-800 dark:text-amber-200">
                          <span>💡</span>
                          <p>{currentPuzzle.hint || 'Look carefully at the position'}</p>
                        </div>

                        {/* Admin Edit Button */}
                        {isAdmin && currentPuzzle && (
                          <div className="mt-3">
                            <Button size="sm" variant="outline" onClick={() => navigate('/puzzle-manager', { state: { editPuzzleId: currentPuzzle._id } })}>
                              Edit Puzzle
                            </Button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Move Navigation: Back and Next Buttons */}
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        onClick={handleBackMove}
                        disabled={historyIndex <= 0}
                        className="flex items-center justify-center gap-2 py-2 px-3 rounded-lg bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-40 disabled:cursor-not-allowed transition-colors text-sm font-medium"
                        title="Back to previous move (Left Arrow key)"
                      >
                        <ArrowLeft className="w-4 h-4" />
                        Back
                      </button>
                      <button
                        onClick={handleNextMove}
                        disabled={historyIndex >= moveHistory.length - 1}
                        className="flex items-center justify-center gap-2 py-2 px-3 rounded-lg bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-40 disabled:cursor-not-allowed transition-colors text-sm font-medium"
                        title="Next move (Right Arrow key)"
                      >
                        Next
                        <ArrowRight className="w-4 h-4" />
                      </button>
                    </div>

                    {/* Jump to latest button when reviewing past moves */}
                    {historyIndex < moveHistory.length - 1 && (
                      <button
                        onClick={() => {
                          const lastIdx = moveHistory.length - 1;
                          setHistoryIndex(lastIdx);
                          setGame(new Chess(moveHistory[lastIdx].fen));
                          setLastMove(moveHistory[lastIdx].from && moveHistory[lastIdx].to ? { from: moveHistory[lastIdx].from!, to: moveHistory[lastIdx].to! } : null);
                          playSound('move');
                        }}
                        className="w-full py-1.5 px-3 rounded-lg bg-primary/10 hover:bg-primary/20 text-primary border border-primary/20 transition-colors text-xs font-medium flex items-center justify-center gap-1.5"
                      >
                        Jump to latest
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    )}

                    <button
                      onClick={solved ? nextPuzzle : resetPuzzle}
                      className={`w-full flex items-center justify-center gap-2 py-2 px-3 rounded-lg transition-colors text-sm font-medium ${
                        !solved
                          ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                          : 'bg-primary text-primary-foreground hover:bg-primary/90'
                      }`}
                    >
                      {solved ? <ArrowRight className="w-5 h-5 stroke-[3]" /> : <RotateCcw className="w-4 h-4" />}
                      {solved ? 'Next Puzzle' : 'Reset'}
                    </button>

                    {/* Reattempt Button - shown when solved */}
                    {solved && (
                      <button
                        onClick={resetPuzzle}
                        className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-lg bg-secondary text-secondary-foreground hover:bg-secondary/80 transition-colors text-sm font-medium"
                      >
                        <RotateCcw className="w-4 h-4" />
                        Reattempt
                      </button>
                    )}
                  </div>
                </div>

                {/* Progress Bar */}
                <div className="card-premium p-3">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-medium text-foreground">Progress</span>
                    <span className="text-xs text-muted-foreground">
                      {Math.round(((currentPuzzleIndex + (solved ? 1 : 0)) / categoryPuzzles.length) * 100)}%
                    </span>
                  </div>
                  <div className="h-1.5 bg-muted rounded-full overflow-hidden">
                    <div
                      className="h-full bg-primary rounded-full transition-all"
                      style={{ width: `${((currentPuzzleIndex + (solved ? 1 : 0)) / categoryPuzzles.length) * 100}%` }}
                    />
                  </div>
                </div>
                {isAdmin && practiceMode && (
                  <div className="card-premium flex flex-col items-center gap-2 p-3">
                    {adminModeSwitchStatus && (
                      <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground" role="status" aria-live="polite">
                        {adminModeSwitchStatus.startsWith('switching-') && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                        <span>
                          {adminModeSwitchStatus === 'switching-ai' && 'Switching to AI mode'}
                          {adminModeSwitchStatus === 'switching-analysis' && 'Switching to Analyze mode'}
                          {adminModeSwitchStatus === 'switched-ai' && 'Switched to AI mode'}
                          {adminModeSwitchStatus === 'switched-analysis' && 'Switched to Analyze mode'}
                        </span>
                      </div>
                    )}
                    <div className="flex items-center justify-center gap-2">
                      <Switch
                        id="admin-puzzle-analysis-mode"
                        checked={adminAnalysisMode}
                        onCheckedChange={handleAdminAnalysisModeChange}
                        disabled={adminModeSwitchStatus?.startsWith('switching-')}
                        aria-label="Analyze puzzle without AI responses"
                      />
                      <Label htmlFor="admin-puzzle-analysis-mode" className="text-sm">
                        Analyze locally (move both sides without AI)
                      </Label>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </AppLayout>
  );
};

export default Puzzles;
