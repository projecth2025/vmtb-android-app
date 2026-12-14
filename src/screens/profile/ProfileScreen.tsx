import { useEffect, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { ImagePlus } from 'lucide-react-native';
import { styles } from '../../theme/styles';
import { FeatureScreenProps, Profile } from '../../types';
import { updateProfile, updateAvatarKey, uploadProfilePhoto } from '../../lib/api/profile';
import { deleteMyAccount } from '../../lib/api/deleteAccount';
import { sendWhatsAppOtp } from '../../lib/api/whatsapp';
import { cleanPhone } from '../../lib/phone';
import { errorMessage } from '../../lib/api/config';
import { supabase } from '../../lib/supabase';
import { Avatar, Button, ErrorBox, Field, FormModal, LegalModal, Page } from '../../components/ui';
import type { LegalDoc } from '../../components/ui';

export function ProfileScreen({ userId, userEmail, role, profile, onProfileChange, onBack, setScreen, onChangeWhatsappNumber }: FeatureScreenProps) {
  const [name, setName] = useState(profile?.full_name ?? '');
  const [profession, setProfession] = useState(profile?.profession ?? '');
  const [hospital, setHospital] = useState(profile?.hospital ?? '');
  const [theme, setTheme] = useState(profile?.theme_preference ?? 'light');
  const [whatsapp, setWhatsapp] = useState(profile?.whatsapp_number?.replace(/^\+/, '') ?? '');
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [legal, setLegal] = useState<LegalDoc | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  // The stored number is server-owned: it only changes once the Edge Function
  // has verified the new one, at which point this screen is re-entered. Re-seed
  // anyway so a profile update arriving while the form is mounted (rather than
  // a remount) cannot leave a stale number on screen.
  useEffect(() => {
    setWhatsapp(profile?.whatsapp_number?.replace(/^\+/, '') ?? '');
  }, [profile?.whatsapp_number]);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const nextWhatsapp = cleanPhone(whatsapp);
      if (nextWhatsapp && nextWhatsapp.length < 7) {
        setError('Enter a valid WhatsApp number.');
        return;
      }
      // Empty -> filled counts as a change too, so a first number takes the
      // same verify path instead of being silently ignored.
      const currentWhatsapp = cleanPhone(profile?.whatsapp_number ?? '');
      const phoneChanged = nextWhatsapp.length >= 7 && nextWhatsapp !== currentWhatsapp;
      await updateProfile(userId, {
        full_name: name.trim(),
        profession: profession.trim(),
        hospital: hospital.trim(),
        theme_preference: theme,
      });
      onProfileChange({
        ...(profile as Profile),
        full_name: name.trim(),
        profession: profession.trim(),
        hospital: hospital.trim(),
        theme_preference: theme,
      });
      if (phoneChanged) {
        // Sent here, once, so the OTP screen never has to send again (a second
        // send would hit the server's 60s per-number cooldown).
        await sendWhatsAppOtp(nextWhatsapp, 'verify');
        onChangeWhatsappNumber?.(nextWhatsapp);
      } else {
        Alert.alert('Profile saved');
      }
    } catch (e) {
      setError(errorMessage(e, 'Could not save the profile.'));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Account deletion (issue #3). The typed confirmation lives in the modal, so
   * a mis-tap on "Delete account" only ever opens a form.
   */
  const confirmDelete = async () => {
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await deleteMyAccount();
    } catch (e) {
      setDeleteError(errorMessage(e, 'Could not delete your account. Please try again.'));
      setDeleteBusy(false);
      return;
    }
    setDeleteOpen(false);
    try {
      // The account is already gone; this only clears the now-invalid session.
      // auth-js drops the local session even when the server rejects the
      // logout call for a user that no longer exists.
      await supabase.auth.signOut();
    } catch (signOutError) {
      console.warn('[profile] global sign-out failed after deletion', signOutError);
      await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
    }
    setDeleteBusy(false);
    Alert.alert('Account deleted', 'Your account has been permanently deleted and you have been signed out.');
  };

  const choosePhoto = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.8,
    });
    if (!result.canceled) setPhotoUri(result.assets[0].uri);
  };

  const uploadPhoto = async () => {
    if (!photoUri) return;
    setBusy(true);
    setError('');
    try {
      const asset = await FileSystem.getInfoAsync(photoUri);
      if (asset.exists && 'size' in asset && asset.size && asset.size > 2_000_000) {
        throw new Error('Image must be 2MB or smaller.');
      }
      const key = await uploadProfilePhoto(photoUri);
      await updateAvatarKey(userId, key);
      onProfileChange({ ...(profile as Profile), avatar_key: key });
      setPhotoUri(null);
      Alert.alert('Photo updated');
    } catch (e) {
      setError(errorMessage(e, 'Could not upload profile photo.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page title="Profile & Settings" onBack={onBack}>
      <View style={styles.photoPicker}>
        <Avatar avatarKey={profile?.avatar_key} name={name || userEmail || '?'} size={64} />
        {photoUri ? null : (
          <Pressable onPress={() => void choosePhoto()} style={styles.row}>
            <ImagePlus size={20} color="#4A90E2" />
            <Text style={styles.link}>Upload profile photo</Text>
          </Pressable>
        )}
      </View>
      {photoUri ? (
        <Button title={busy ? 'Uploading…' : 'Change selected photo'} onPress={() => void uploadPhoto()} disabled={busy} />
      ) : null}
      <Text style={styles.muted}>{userEmail}</Text>
      <Field label="Full name" value={name} onChangeText={setName} />
      <Field label="Profession" value={profession} onChangeText={setProfession} />
      <Field label="Hospital / Institution" value={hospital} onChangeText={setHospital} />
      <Field
        label="WhatsApp number"
        value={whatsapp}
        onChangeText={(value) => setWhatsapp(cleanPhone(value))}
        keyboardType="phone-pad"
        placeholder="Re-verify after change"
      />
      <Text style={styles.muted}>
        {profile?.whatsapp_verified
          ? 'WhatsApp is verified. Changing the number requires a new verification code.'
          : 'WhatsApp is not verified yet.'}
      </Text>
      {!profile?.whatsapp_verified && (
        <Button
          title="Verify WhatsApp now"
          secondary
          onPress={() => setScreen?.('verify-phone')}
        />
      )}
      <Text style={styles.label}>Role</Text>
      <Text style={styles.bodyText}>{roleLabel(role)}</Text>
      <Text style={styles.sectionTitle}>Appearance</Text>
      {(['light', 'dark', 'system'] as const).map((value) => (
        <Pressable key={value} onPress={() => setTheme(value)} style={styles.rowBetween}>
          <Text style={styles.bodyText}>{value[0].toUpperCase() + value.slice(1)}</Text>
          <View style={[styles.radio, theme === value && styles.radioActive]} />
        </Pressable>
      ))}
      {error ? <ErrorBox message={error} /> : null}
      <Button title={busy ? 'Saving…' : 'Save profile and settings'} onPress={() => void save()} disabled={busy} />

      {/* Account deletion (issue #3): its own section, apart from Save, so a
          permanent action can never be the button next to "Save". */}
      <View style={styles.dangerZone}>
        <Text style={styles.sectionTitle}>Delete account</Text>
        <Text style={styles.muted}>
          Permanently removes your account, your profile and photo, and your voice recordings. Cases you
          own that are not shared with an MTB are deleted too; cases and MTBs you share are handed to
          another member so your colleagues keep their work. This cannot be undone.
        </Text>
        <Button
          title="Delete account"
          danger
          onPress={() => {
            setDeleteConfirm('');
            setDeleteError('');
            setDeleteOpen(true);
          }}
        />
      </View>

      {/* Legal links (issue #3, web parity: footer links stay reachable
          while signed in). */}
      <View style={styles.legalRow}>
        <Pressable onPress={() => setLegal('privacy')} accessibilityLabel="Privacy Policy">
          <Text style={styles.legalLink}>Privacy Policy</Text>
        </Pressable>
        <Text style={styles.muted}>·</Text>
        <Pressable onPress={() => setLegal('terms')} accessibilityLabel="Terms of Use">
          <Text style={styles.legalLink}>Terms of Use</Text>
        </Pressable>
      </View>

      <LegalModal doc={legal} onClose={() => setLegal(null)} />

      {/* Delete Account confirm modal (issue #3): typed confirmation, and the
          action itself is the only thing that can run here. */}
      <FormModal visible={deleteOpen} title="Delete your account" onClose={() => setDeleteOpen(false)}>
        <View style={styles.errorBox}>
          <Text style={styles.errorBoxText}>
            This permanently deletes your account and everything attached to it: your profile and photo,
            your voice recordings, and every case you own that is not shared with an MTB. Cases and MTBs
            shared with colleagues are transferred to another member so their work survives. This cannot
            be undone.
          </Text>
        </View>
        <Field
          label="Type DELETE to confirm"
          value={deleteConfirm}
          onChangeText={setDeleteConfirm}
          placeholder="DELETE"
          autoCapitalize="none"
          autoCorrect={false}
        />
        {deleteError ? <ErrorBox message={deleteError} /> : null}
        <View style={styles.confirmRow}>
          <View style={styles.confirmCol}>
            <Button
              title="Cancel"
              secondary
              disabled={deleteBusy}
              onPress={() => setDeleteOpen(false)}
            />
          </View>
          <View style={styles.confirmCol}>
            <Button
              title={deleteBusy ? 'Deleting…' : 'Delete my account'}
              danger
              busy={deleteBusy}
              disabled={deleteConfirm.trim() !== 'DELETE'}
              onPress={() => void confirmDelete()}
            />
          </View>
        </View>
      </FormModal>
    </Page>
  );
}

function roleLabel(role: string) {
  return role === 'site_data_coordinator' ? 'Site Data Coordinator' : role === 'mtb_expert' ? 'MTB Expert' : 'Clinician';
}
