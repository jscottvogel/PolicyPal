import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { getCurrentUser, fetchAuthSession } from 'aws-amplify/auth';
import { Hub } from 'aws-amplify/utils';
import { callApi } from '../lib/api';

const AuthContext = createContext({
    user: null,
    isAdmin: false,
    loading: true,
    isReviewer: false,
    openTasks: 0,
    refreshReviews: () => {},
});

export const AuthProvider = ({ children }) => {
    const [user, setUser] = useState(null);
    const [isAdmin, setIsAdmin] = useState(false);
    const [loading, setLoading] = useState(true);
    const [review, setReview] = useState({ isReviewer: false, openTasks: 0 });

    const refreshReviews = useCallback(async () => {
        try {
            const r = await callApi('reviews.me');
            setReview({ isReviewer: !!r?.isReviewer, openTasks: Number(r?.openTasks) || 0 });
        } catch {
            setReview({ isReviewer: false, openTasks: 0 });
        }
    }, []);

    const checkUser = async () => {
        try {
            const currentUser = await getCurrentUser();
            const session = await fetchAuthSession();
            const groups = session.tokens?.accessToken?.payload['cognito:groups'] || [];

            setUser(currentUser);
            setIsAdmin(groups.includes('Admins'));
            refreshReviews();
        } catch (e) {
            setUser(null);
            setIsAdmin(false);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        checkUser();

        // Listen for auth events
        const listener = Hub.listen('auth', (data) => {
            switch (data.payload.event) {
                case 'signedIn':
                    checkUser();
                    break;
                case 'signedOut':
                    setUser(null);
                    setIsAdmin(false);
                    break;
            }
        });

        return () => listener();
    }, []);

    return (
        <AuthContext.Provider value={{ user, isAdmin, loading, ...review, refreshReviews }}>
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => useContext(AuthContext);
