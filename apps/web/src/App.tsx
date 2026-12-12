import React from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { homePath } from './components/navigation';
import { WorkspaceLayout } from './components/WorkspaceLayout';
import { AuthProvider, useAuth } from './context/AuthContext';
import { AdminAuditPage } from './pages/AdminAuditPage';
import { AdminChannelsPage } from './pages/AdminChannelsPage';
import { AdminRolesPage } from './pages/AdminRolesPage';
import { AdminUsersPage } from './pages/AdminUsersPage';
import { AgentInboxPage } from './pages/AgentInboxPage';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { ContactsPage } from './pages/ContactsPage';
import { CoordinationPage } from './pages/CoordinationPage';
import { KnowledgePage } from './pages/KnowledgePage';
import { LoginPage } from './pages/LoginPage';
import { PasswordSetPage } from './pages/PasswordSetPage';
import { PasswordForgotPage } from './pages/PasswordForgotPage';
import { QaPage } from './pages/QaPage';
import { RoutingAdminPage } from './pages/RoutingAdminPage';
import { SupervisorPage } from './pages/SupervisorPage';
import { TrainingPage } from './pages/TrainingPage';
import { WfmPage } from './pages/WfmPage';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 15_000,
    },
  },
});

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { token } = useAuth();
  if (!token) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

function Home() {
  const { user } = useAuth();
  return <Navigate to={homePath(user)} replace />;
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/password/set" element={<PasswordSetPage />} />
      <Route path="/password/forgot" element={<PasswordForgotPage />} />
      <Route
        path="/workspace"
        element={
          <ProtectedRoute>
            <WorkspaceLayout />
          </ProtectedRoute>
        }
      >
        <Route path="agent/inbox" element={<AgentInboxPage />} />
        <Route path="agent/conversations/:conversationId" element={<AgentInboxPage />} />
        <Route path="agent/contacts" element={<ContactsPage />} />
        <Route path="supervisor/overview" element={<SupervisorPage />} />
        <Route path="coordination/cases" element={<CoordinationPage />} />
        <Route path="coordination/work-items" element={<CoordinationPage />} />
        <Route path="knowledge/documents" element={<KnowledgePage />} />
        <Route path="qa/evaluations" element={<QaPage />} />
        <Route path="analytics/overview" element={<AnalyticsPage />} />
        <Route path="wfm/forecast" element={<WfmPage />} />
        <Route path="training" element={<TrainingPage />} />
        <Route path="admin/users" element={<AdminUsersPage />} />
        <Route path="admin/roles" element={<AdminRolesPage />} />
        <Route path="admin/channels" element={<AdminChannelsPage />} />
        <Route path="admin/routing" element={<RoutingAdminPage />} />
        <Route path="admin/audit" element={<AdminAuditPage />} />
        <Route index element={<Home />} />
      </Route>
      <Route path="*" element={<Navigate to="/workspace" replace />} />
    </Routes>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <BrowserRouter>
          <AppRoutes />
        </BrowserRouter>
      </AuthProvider>
    </QueryClientProvider>
  );
}
