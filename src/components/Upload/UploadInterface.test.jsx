import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { UploadInterface } from './UploadInterface';

const storageMocks = vi.hoisted(() => ({ list: vi.fn(), remove: vi.fn() }));
vi.mock('aws-amplify/storage', () => ({ list: storageMocks.list, remove: storageMocks.remove }));

vi.mock('@aws-amplify/ui-react-storage', () => ({
    StorageManager: ({ onUploadSuccess }) => (
        <div data-testid="storage-manager">
            <button onClick={() => onUploadSuccess({ key: 'new.pdf' })}>Simulate Upload</button>
        </div>
    ),
}));
vi.mock('@aws-amplify/ui-react-storage/styles.css', () => ({}));

window.confirm = vi.fn(() => true);
window.alert = vi.fn();

const dataMocks = vi.hoisted(() => ({ sync: vi.fn(), getIndexedFiles: vi.fn(), chat: vi.fn() }));
vi.mock('aws-amplify/data', () => ({
    generateClient: () => ({
        mutations: { sync: dataMocks.sync },
        queries: { getIndexedFiles: dataMocks.getIndexedFiles, chat: dataMocks.chat },
    }),
}));

describe('UploadInterface', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        storageMocks.list.mockResolvedValue({
            items: [
                { path: 'public/policy1.pdf', size: 1024, lastModified: new Date() },
                { path: 'public/policy2.pdf', size: 2048, lastModified: new Date() },
            ],
        });
        storageMocks.remove.mockResolvedValue({});
        dataMocks.getIndexedFiles.mockResolvedValue({ data: ['public/policy1.pdf'] });
        dataMocks.sync.mockResolvedValue({ data: { success: true, message: 'Sync started' } });
    });

    it('renders and lists files with index status', async () => {
        render(<UploadInterface />);
        expect(screen.getByText('Policy Management')).toBeInTheDocument();
        expect(await screen.findByText('policy1.pdf')).toBeInTheDocument();
        expect(screen.getByText('policy2.pdf')).toBeInTheDocument();
        expect(screen.getByText('Indexed')).toBeInTheDocument();
        expect(screen.getByText('Pending')).toBeInTheDocument();
    });

    it('refreshes list on upload success', async () => {
        render(<UploadInterface />);
        await screen.findByText('policy1.pdf');
        fireEvent.click(screen.getByText('Simulate Upload'));
        await waitFor(() => expect(storageMocks.list).toHaveBeenCalledTimes(2));
    });

    it('deletes file when confirmed', async () => {
        render(<UploadInterface />);
        await screen.findByText('policy1.pdf');
        fireEvent.click(screen.getAllByText('Delete')[0]);
        expect(window.confirm).toHaveBeenCalled();
        expect(storageMocks.remove).toHaveBeenCalledWith({ path: 'public/policy1.pdf' });
        await waitFor(() => expect(storageMocks.list).toHaveBeenCalledTimes(2));
    });

    it('triggers sync for all files', async () => {
        render(<UploadInterface />);
        await screen.findByText('policy1.pdf');
        fireEvent.click(screen.getByRole('button', { name: 'Sync All' }));
        await waitFor(() => expect(dataMocks.sync).toHaveBeenCalledWith());
    });

    it('triggers sync for a single file', async () => {
        render(<UploadInterface />);
        await screen.findByText('policy1.pdf');
        fireEvent.click(screen.getAllByRole('button', { name: 'Sync' })[0]);
        await waitFor(() => expect(dataMocks.sync).toHaveBeenCalledWith({ filePath: 'public/policy1.pdf' }));
    });
});
