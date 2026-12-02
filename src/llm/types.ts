import type { FittedContextReference } from '../decisionContracts';

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
  sources?: readonly FittedContextReference[];
}
