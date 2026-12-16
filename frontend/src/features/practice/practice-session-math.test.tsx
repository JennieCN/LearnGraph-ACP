import { render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  ExerciseAnswerCard,
  ExerciseResponseInput,
  ExerciseRichText,
} from '@/features/learning/exercise-cards'
import type { AnswerResult, Exercise } from '@/types/learning'

describe('Practice math rendering', () => {
  it('renders inline and block LaTeX formulas via KaTeX in prompts, options, and explanations', async () => {
    const { container } = render(
      <div>
        <ExerciseRichText text="求导：$f(x) = x^2 + 3x$，并验证 $$\int_0^1 x^2\,dx = \frac{1}{3}$$" />
        <ExerciseResponseInput
          answer=""
          idPrefix="math-test"
          onAnswerChange={vi.fn()}
          options={['$f\'(x) = 2x + 3$', '$f\'(x) = x^2$']}
          questionType="single_choice"
        />
        <ExerciseResponseInput
          answer={[]}
          idPrefix="math-mc"
          onAnswerChange={vi.fn()}
          options={['$a^2 + b^2 = c^2$']}
          questionType="multiple_choice"
        />
      </div>,
    )

    await waitFor(() => {
      expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(4)
    })
    expect(container.querySelector('.katex-error')).toBeNull()
    // Radio and checkbox labels must use relaxed line-height and avoid invalid <span><div> nesting.
    const labels = Array.from(container.querySelectorAll('label'))
    expect(labels.length).toBeGreaterThanOrEqual(3)
    for (const label of labels) {
      expect(label.className).toContain('leading-relaxed')
    }
    expect(container.querySelector('span > div.exercise-markdown')).toBeNull()
  })

  it('renders KaTeX formulas in selected answer and exercise.explanation inside ExerciseAnswerCard', async () => {
    const exercise: Exercise = {
      id: 'ex-1',
      node_id: 'n-1',
      question_type: 'single_choice',
      prompt: '已知 $y = e^{2x}$，求 $y\'$',
      options: ['$2e^{2x}$', '$e^{2x}$'],
      explanation: '由链式法则得 $\\frac{dy}{dx} = 2e^{2x}$。',
      source_refs: [],
    }
    const result: AnswerResult = {
      attempt_id: 'att-1',
      is_correct: true,
      feedback: '正确，利用链式法则 $u = 2x$。',
      evidence_signal_id: 'sig-1',
      mastery_star_awarded: false,
    }

    const { container } = render(
      <ExerciseAnswerCard
        answer="$2e^{2x}$"
        exercise={exercise}
        onAnswerChange={vi.fn()}
        result={result}
      />,
    )

    await waitFor(() => {
      // prompt (2) + 2 options + selected answer + feedback + explanation >= 6 KaTeX spans
      expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(6)
    })
    expect(container.querySelector('.katex-error')).toBeNull()
  })
})
