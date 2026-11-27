import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { ChatMessage } from './ChatMessage';

const citations = [
  { docTitle: 'Leave Policy', num: '3.1', eid: 'sec_3__para_1', heading: 'Annual leave', versionLabel: '2.0', effectiveFrom: '2026-01-01T00:00:00Z', text: 'Employees accrue 20 days.' },
  { docTitle: 'Travel Policy', num: '1.2', heading: 'Scope', versionLabel: '1.0', viaEdge: 'REFERENCES', text: 'Applies to all staff.' },
];

describe('ChatMessage', () => {
  it('renders user message without sources', () => {
    render(<ChatMessage message="User said this" isUser />);
    expect(screen.getByText('User said this')).toBeInTheDocument();
    expect(screen.queryByText('Sources')).not.toBeInTheDocument();
  });

  it('renders markdown and citation cards with metadata', () => {
    render(<ChatMessage message="You get **20 days** [1] see also [2]." isUser={false} citations={citations} msgId="t1" />);
    expect(screen.getByText('20 days').tagName).toBe('STRONG');
    expect(screen.getByRole('heading', { name: 'Sources' })).toBeInTheDocument();
    expect(screen.getByText('Leave Policy')).toBeInTheDocument();
    expect(screen.getByText('3.1 · sec_3__para_1')).toBeInTheDocument();
    expect(screen.getByText('Annual leave')).toBeInTheDocument();
    expect(screen.getByText('v2.0')).toBeInTheDocument();
    expect(screen.getByText('effective 2026-01-01')).toBeInTheDocument();
    expect(screen.getByText('via REFERENCES')).toBeInTheDocument();
  });

  it('links inline [n] markers to citation anchors', () => {
    render(<ChatMessage message="Answer [1] and [2]." isUser={false} citations={citations} msgId="t2" />);
    const m1 = screen.getByTestId('cite-marker-1');
    expect(m1).toHaveAttribute('href', '#cite-t2-1');
    expect(document.getElementById('cite-t2-1')).toBeInTheDocument();
    expect(screen.getByTestId('cite-marker-2')).toHaveAttribute('href', '#cite-t2-2');
  });

  it('shows confidence tone and escalation banner', () => {
    render(<ChatMessage message="Low" isUser={false} confidence={0.42} escalated ticketId="abcdef123456" />);
    const badge = screen.getByTestId('confidence');
    expect(badge).toHaveClass('chip-red');
    expect(badge).toHaveTextContent('42%');
    expect(screen.getByRole('note')).toHaveTextContent('abcdef12');
  });

  it('calls Talk to HR handler', () => {
    const fn = vi.fn();
    render(<ChatMessage message="Hi" isUser={false} confidence={0.9} onTalkToHR={fn} msgId="x" />);
    expect(screen.getByTestId('confidence')).toHaveClass('chip-green');
    screen.getByRole('button', { name: /Talk to HR/ }).click();
    expect(fn).toHaveBeenCalled();
  });
});
