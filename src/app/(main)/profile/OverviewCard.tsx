import { useState } from 'react';
import { Loader2, Pencil, Save, UserRound } from 'lucide-react';
import { toast } from 'sonner';

import { NotAvailable } from '@/components/NotAvailable/NotAvailable';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useAvailability } from '@/hooks/useAvailability';
import { useProfile, useUpdateDisplayName } from '@/hooks/useProfile';
import { formatDate } from './formatDate';
import s from './page.module.scss';

function OverviewSkeleton() {
  return (
    <div className={s.profileSummary}>
      <div className={`${s.skeleton} ${s.skeletonAvatar}`} />
      <div className={s.profileIdentity}>
        <div className={`${s.skeleton} ${s.skeletonLabel}`} />
        <div className={`${s.skeleton} ${s.skeletonDisplayName}`} />
        <div className={`${s.skeleton} ${s.skeletonJoinedDate}`} />
      </div>
    </div>
  );
}

function NameEditor({ current, onClose }: { current: string; onClose: () => void }) {
  const { mutate: updateDisplayName, isPending: isSaving } = useUpdateDisplayName();
  const [value, setValue] = useState(current);
  const name = value.trim();
  const canSave = name !== '' && name !== current;

  const save = () => {
    if (!canSave) return;
    updateDisplayName(name, {
      onSuccess: onClose,
      onError: () => toast.error('Failed to update display name.'),
    });
  };

  return (
    <div className={s.nameEditor}>
      <Input
        className={s.nameInput}
        value={value}
        maxLength={50}
        autoFocus
        disabled={isSaving}
        aria-label="Display name"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
          if (e.key === 'Enter') save();
        }}
      />
      <div className={s.nameEditorActions}>
        <Button type="button" size="sm" disabled={isSaving || !canSave} onClick={save} aria-label="Save display name">
          {isSaving ? <Loader2 className="animate-spin" /> : <Save />}
          Save
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={isSaving} onClick={onClose}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export function OverviewCard() {
  const query = useProfile();
  const { data: profile } = query;
  const availability = useAvailability(query);
  const [isEditing, setIsEditing] = useState(false);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Profile</CardTitle>
      </CardHeader>
      <CardContent className={s.overviewBody}>
        {availability === 'loading' ? (
          <OverviewSkeleton />
        ) : availability === 'unavailable' ? (
          <NotAvailable compact />
        ) : (
          <div className={s.profileSummary}>
            <div className={s.profileAvatar} aria-hidden="true">
              <UserRound />
            </div>
            <div className={s.profileIdentity}>
              <span className={s.identityLabel}>Display name</span>
              {isEditing && profile ? (
                <NameEditor current={profile.displayName} onClose={() => setIsEditing(false)} />
              ) : (
                <div className={s.nameRow}>
                  <span data-testid="profile-address" className={s.displayName}>
                    {profile?.displayName}
                  </span>
                  {profile && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className={s.editBtn}
                      onClick={() => setIsEditing(true)}
                      aria-label="Edit display name"
                    >
                      <Pencil />
                    </Button>
                  )}
                </div>
              )}
              {profile?.createdAt && (
                <p className={s.joinedDate}>
                  Member since <strong>{formatDate(profile.createdAt)}</strong>
                </p>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
