import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Sidenote } from '../Sidenote';

it('does not advertise changing the AI model in the scheduling guide', () => {
  render(<Sidenote onUsePrompt={() => {}} />);

  expect(screen.getByRole('heading', { name: 'Cẩm Nang Trợ Lý' })).toBeInTheDocument();
  expect(screen.queryAllByText(/(?:đổi|chọn) mô hình AI|tùy biến bộ não AI/i)).toHaveLength(0);
});
