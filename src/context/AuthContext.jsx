import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { getCurrentUser, fetchAuthSession } from 'aws-amplify/auth';
import { Hub } from 'aws-amplify/utils';
import { callApi } from '../lib/api';
import { setLang } from '../i18n';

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
    const [isHrAdmin, setIsHrAdmin] = useState(false);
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

    // Own profile: manager flag (Team page) and preferred language (server preference wins at sign-in).
    const [isManager, setIsManager] = useState(false);
    const loadProfile = useCallback(async () => {
        try {
            const p = await callApi('profile.get');
            setIsManager(String(p?.role || '').toLowerCase() === 'manager');
            if (p?.preferredLanguage) setLang(p.preferredLanguage);
        } catch {
            setIsManager(false);
        }
    }, []);

    const checkUser = async () => {
        try {
            const currentUser = await getCurrentUser();
            const session = await fetchAuthSession();
            const groups = session.tokens?.accessToken?.payload['cognito:groups'] || [];

            setUser(currentUser);
            setIsAdmin(groups.includes('Admins'));
            setIsHrAdmin(groups.includes('Admins') || groups.includes('HRAdmins'));
            refreshReviews();
            loadProfile();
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
        <AuthContext.Provider value={{ user, isAdmin, isHrAdmin, isManager, loading, ...review, refreshReviews }}>
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => useContext(AuthContext);
