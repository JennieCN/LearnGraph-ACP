import { render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ExerciseResponseInput, ExerciseRichText } from '@/features/learning/exercise-cards'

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
      </div>,
    )

    await waitFor(() => {
      expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(3)
    })
    expect(container.querySelector('.katex-error')).toBeNull()
  })
})
