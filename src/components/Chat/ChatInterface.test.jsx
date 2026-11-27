import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { ChatInterface } from './ChatInterface';

const mocks = vi.hoisted(() => ({ chat: vi.fn(), policyMutation: vi.fn() }));
vi.mock('aws-amplify/data', () => ({
  generateClient: () => ({ queries: { chat: mocks.chat }, mutations: { policyMutation: mocks.policyMutation } }),
}));

window.HTMLElement.prototype.scrollIntoView = vi.fn();

const send = (text) => {
  fireEvent.change(screen.getByPlaceholderText('Ask me anything...'), { target: { value: text } });
  fireEvent.click(screen.getByTitle('Send message'));
};

describe('ChatInterface', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders welcome message and h1', () => {
    render(<ChatInterface />);
    expect(screen.getByRole('heading', { level: 1, name: 'Ask PolicyPal' })).toBeInTheDocument();
    expect(screen.getByText(/Ask me anything about your company policies/)).toBeInTheDocument();
  });

  it('sends message with asOf and renders response with citations', async () => {
    mocks.chat.mockResolvedValue({
      data: { answer: 'You get 20 days [1].', confidence: 0.82, citations: [{ docTitle: 'Leave Policy', num: '3.1', text: 'snippet' }] },
    });
    render(<ChatInterface />);
    fireEvent.change(screen.getByLabelText('As of'), { target: { value: '2025-06-01' } });
    send('PTO?');
    expect(screen.getByText('PTO?')).toBeInTheDocument();
    expect(await screen.findByText('Leave Policy')).toBeInTheDocument();
    expect(mocks.chat).toHaveBeenCalledWith({ message: 'PTO?', asOf: '2025-06-01' });
    expect(screen.getByTestId('confidence')).toHaveTextContent('82%');
  });

  it('creates an HR escalation from Talk to HR', async () => {
    mocks.chat.mockResolvedValue({ data: { answer: 'Maybe.', confidence: 0.65, citations: [], qaId: 'qa1' } });
    mocks.policyMutation.mockResolvedValue({ data: JSON.stringify(JSON.stringify({ ok: true, data: { id: 'ticket-12345678' } })) });
    render(<ChatInterface />);
    send('Edge case?');
    fireEvent.click(await screen.findByRole('button', { name: /Talk to HR/ }));
    await waitFor(() => expect(screen.getByText(/HR ticket ticket-1 opened/)).toBeInTheDocument());
    const arg = mocks.policyMutation.mock.calls[0][0];
    expect(arg.action).toBe('escalations.create');
    expect(JSON.parse(arg.payload)).toMatchObject({ question: 'Edge case?', qaId: 'qa1' });
  });

  it('shows escalated banner', async () => {
    mocks.chat.mockResolvedValue({ data: { answer: 'Unsure', confidence: 0.3, escalated: true, ticketId: 'tkt99999xyz', citations: [] } });
    render(<ChatInterface />);
    send('Hard question');
    expect(await screen.findByRole('note')).toHaveTextContent('escalated to HR');
  });

  it('handles errors gracefully', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.chat.mockRejectedValue(new Error('API Error'));
    render(<ChatInterface />);
    send('Fail');
    expect(await screen.findByText(/encountered an error/)).toBeInTheDocument();
  });
});
