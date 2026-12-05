import React, { createContext, useContext, useMemo, useReducer } from 'react';
import { DEFAULT_TOPIC_IDS, toggleTopicSelection } from './topicsCatalog';

// Drafts for the onboarding wizard. Topics are persisted on the finish step.
interface OnboardingState {
  selectedTopics: string[];
  limitHit: boolean;
}

type Action = { type: 'toggleTopic'; id: string };

function reducer(state: OnboardingState, action: Action): OnboardingState {
  switch (action.type) {
    case 'toggleTopic': {
      const { selected, limitHit } = toggleTopicSelection(state.selectedTopics, action.id);
      return { selectedTopics: selected, limitHit };
    }
  }
}

interface OnboardingValue extends OnboardingState {
  toggleTopic: (id: string) => void;
}

const OnboardingContext = createContext<OnboardingValue | null>(null);

export const OnboardingProvider: React.FC<{
  initialTopics?: string[];
  children: React.ReactNode;
}> = ({ initialTopics, children }) => {
  const [state, dispatch] = useReducer(reducer, {
    selectedTopics: initialTopics ?? [...DEFAULT_TOPIC_IDS],
    limitHit: false,
  });

  const value = useMemo<OnboardingValue>(
    () => ({
      ...state,
      toggleTopic: (id: string) => dispatch({ type: 'toggleTopic', id }),
    }),
    [state]
  );

  return <OnboardingContext.Provider value={value}>{children}</OnboardingContext.Provider>;
};

export function useOnboarding(): OnboardingValue {
  const ctx = useContext(OnboardingContext);
  if (!ctx) throw new Error('useOnboarding must be used inside OnboardingProvider');
  return ctx;
}
