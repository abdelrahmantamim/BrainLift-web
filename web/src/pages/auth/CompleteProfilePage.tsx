import React, { useState } from 'react';
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, Loader2 } from 'lucide-react';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { STUDY_LEVELS, isStudyLevel } from '@/components/auth/studyLevels';
import { Select } from '@/components/ui/Select';
import { useAuthStore } from '@/store/authStore';
import { needsStudyLevel } from '@/services/auth.service';
import { clearIntendedPath, resolveNextPath } from '@/lib/authNavigation';
import { describeApiError } from '@/lib/apiErrors';

/**
 * The one question a new Google/Apple account is asked: the study level.
 * Shown once; accounts that already have a level are sent straight on.
 */
export const CompleteProfilePage: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const user = useAuthStore((state) => state.user);
  const updateProfile = useAuthStore((state) => state.updateProfile);
  const logout = useAuthStore((state) => state.logout);
  const [level, setLevel] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [next] = useState(() =>
    resolveNextPath((location.state as { next?: unknown } | null)?.next, searchParams.get('next')),
  );

  if (!needsStudyLevel(user)) {
    return <Navigate to={next} replace />;
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!isStudyLevel(level)) {
      setError('Choose your study level to continue.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await updateProfile({ studentType: level, student_type: level }, { silent: true });
      clearIntendedPath();
      navigate(next, { replace: true });
    } catch (reason) {
      setError(describeApiError(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <AuthLayout>
      <div className="glass-auth p-5 sm:p-8">
        <div className="text-center mb-6">
          <h1 className="font-heading text-3xl text-pg-navy mb-2">One quick question</h1>
          <p className="text-pg-text-secondary">
            Tell us your study level so BrainLift can pitch explanations, flashcards and quizzes at the right depth.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5" data-testid="complete-profile-form" noValidate>
          <div>
            <label htmlFor="complete-profile-level" className="block text-sm font-semibold text-pg-text mb-1.5">
              I am a...
            </label>
            <Select
              id="complete-profile-level"
              data-testid="complete-profile-level"
              options={STUDY_LEVELS}
              placeholder="Select your level"
              value={level}
              invalid={!!error && !isStudyLevel(level)}
              aria-describedby={error ? 'complete-profile-error' : undefined}
              onChange={(event) => {
                setLevel(event.target.value);
                setError(null);
              }}
            />
            {error && (
              <p id="complete-profile-error" role="alert" className="mt-1 text-sm text-pg-coral font-medium">
                {error}
              </p>
            )}
          </div>

          <button
            type="submit"
            disabled={saving}
            data-testid="complete-profile-submit"
            className="w-full btn-gradient py-3.5 text-base flex items-center justify-center gap-2 cursor-pointer"
          >
            {saving ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin" />
                Saving...
              </>
            ) : (
              <>
                Continue
                <ArrowRight size={18} />
              </>
            )}
          </button>
        </form>

        {user?.email && (
          <p className="mt-6 text-center text-sm text-pg-text-secondary">
            Signed in as <span className="font-semibold break-all">{user.email}</span>.{' '}
            <button type="button" onClick={() => void logout()} className="link-auth bg-transparent border-0 p-0 cursor-pointer">
              Not you? Sign out
            </button>
          </p>
        )}
      </div>
    </AuthLayout>
  );
};
