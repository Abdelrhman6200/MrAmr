import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppProvider, useApp } from './context.jsx';
import Layout from './components/Layout.jsx';
import Login from './pages/Login.jsx';
import ResetPassword from './pages/ResetPassword.jsx';
import ChoosePassword from './pages/ChoosePassword.jsx';
import Setup from './pages/Setup.jsx';
import ServerUnreachable from './pages/ServerUnreachable.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Tasks from './pages/Tasks.jsx';
import Projects from './pages/Projects.jsx';
import ProjectDetail from './pages/ProjectDetail.jsx';
import CalendarPage from './pages/Calendar.jsx';
import Team from './pages/Team.jsx';
import Reports from './pages/Reports.jsx';
import Users from './pages/Users.jsx';
import Settings from './pages/Settings.jsx';
import Sops from './pages/Sops.jsx';
import Guides from './pages/Guides.jsx';
import Platform from './pages/Platform.jsx';
import Recurring from './pages/Recurring.jsx';
import Grades from './pages/Grades.jsx';
import Audit from './pages/Audit.jsx';
import Activity from './pages/Activity.jsx';
import Calls from './pages/Calls.jsx';
import Centers from './pages/Centers.jsx';
import { Spinner } from './components/ui.jsx';
import { canSeePlatform } from './pages/Platform.jsx';
import { canSeeGrades } from './pages/Grades.jsx';

// Pages outside someone's nav go back to the dashboard rather than load and
// collect refusals (the server enforces the same rules).
const Only = ({ when, children }) => (when ? children : <Navigate to="/" replace />);

function Routed() {
  const { user, booting, meta, bootError, isUserAdmin } = useApp();
  const location = useLocation();
  if (booting)
    return (
      <div className="boot">
        <Spinner />
      </div>
    );
  if (bootError || !meta) return <ServerUnreachable />;
  // Reset links work whether or not someone is signed in on this device.
  if (location.pathname === '/reset') return <ResetPassword />;
  if (!user) return meta.needsSetup ? <Setup /> : <Login />;
  if (user.must_change_password) return <ChoosePassword />;
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/tasks" element={<Tasks />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/:id" element={<ProjectDetail />} />
        <Route path="/calendar" element={<CalendarPage />} />
        <Route path="/calls" element={<Calls />} />
        <Route path="/centers" element={<Centers />} />
        <Route path="/team" element={<Team />} />
        <Route path="/reports" element={<Reports />} />
        <Route path="/users" element={<Users />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="/sops" element={<Sops />} />
        <Route path="/guides" element={<Guides />} />
        <Route path="/platform" element={<Only when={canSeePlatform(meta, user)}><Platform /></Only>} />
        <Route path="/recurring" element={<Recurring />} />
        <Route path="/grades" element={<Only when={canSeeGrades(meta, user)}><Grades /></Only>} />
        <Route path="/audit" element={<Only when={isUserAdmin}><Audit /></Only>} />
        <Route path="/activity" element={<Only when={isUserAdmin}><Activity /></Only>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  );
}

export default function App() {
  return (
    <AppProvider>
      <Routed />
    </AppProvider>
  );
}
