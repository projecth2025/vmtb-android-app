import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, Text } from 'react-native';
import { styles } from '../../theme/styles';
import { Profile, Screen } from '../../types';
import { cleanPhone } from '../../lib/phone';
import { sendWhatsAppOtp, verifyOtpForExistingUser } from '../../lib/api/whatsapp';
import { fetchProfile } from '../../lib/api/profile';
import { errorMessage } from '../../lib/api/config';
import { AuthButton, ErrorBox, Field, Page, PhoneFields } from '../../components/ui';

interface VerifyPhoneScreenProps {
  userId: string;
  initialPhone?: string;
  requiresPhoneCollection?: boolean;
  /**
   * Set when this screen was opened from Profile with a newly-typed number:
   * the code has already been sent to it, so the screen opens on the code step
   * bound to this number and must not send again.
   */
  pendingPhone?: string;
  setScreen: (screen: Screen) => void;
  onVerified: () => void;
  /** Receives the refetched profile after a successful number change. */
  onProfileChange?: (profile: Profile) => void;
  onBack: () => void;
}

export function VerifyPhoneScreen({
  userId,
  initialPhone,
  requiresPhoneCollection,
  pendingPhone,
  setScreen,
  onVerified,
  onProfileChange,
  onBack,
}: VerifyPhoneScreenProps) {
  const isChange = !!pendingPhone;
  const [step, setStep] = useState<'collect' | 'verify'>(
    isChange || (initialPhone && !requiresPhoneCollection) ? 'verify' : 'collect',
  );
  const [countryCode, setCountryCode] = useState('91');
  const [phone, setPhone] = useState(initialPhone ? initialPhone.replace(/^\+?\d{0,2}/, '') : '');
  const [fullPhone, setFullPhone] = useState(isChange ? (pendingPhone as string) : (initialPhone ?? ''));
  const [otp, setOtp] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [cooldown, setCooldown] = useState(isChange ? 60 : 0);
  const autoSent = useRef(false);

  useEffect(() => {
    // A number change arrives with its code already sent; auto-sending here
    // would issue a second code and hit the server's 60s per-number cooldown.
    if (isChange || step !== 'verify' || autoSent.current) return;
    autoSent.current = true;
    void sendCode(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const sendCode = async (silent = false) => {
    // Once we are on the code step the target is the number the code went to
    // (`fullPhone`); only the collect step builds one from the country fields.
    const digits = step === 'verify' && fullPhone ? fullPhone : cleanPhone(countryCode + phone);
    if (digits.length < 7) {
      if (!silent) setError('Enter a valid WhatsApp number.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await sendWhatsAppOtp(digits, 'verify');
      setFullPhone(digits);
      setStep('verify');
      setOtp('');
      setCooldown(60);
    } catch (e) {
      setError(errorMessage(e, 'We could not send your WhatsApp verification code.'));
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    if (otp.length !== 6) return setError('Enter the complete 6-digit WhatsApp code.');
    setBusy(true);
    setError('');
    try {
      await verifyOtpForExistingUser({ phone: fullPhone, otp, userId });
      const profile = await fetchProfile(userId);
      if (isChange) {
        // The Edge Function owns this write; confirm it landed before telling
        // the user their number changed.
        if (!profile || cleanPhone(profile.whatsapp_number ?? '') !== fullPhone) {
          throw new Error('Your new number could not be saved. Please try again.');
        }
        onProfileChange?.(profile);
        setScreen('profile');
        Alert.alert('New number verified and updated', 'Your WhatsApp number has been verified and updated.');
        return;
      }
      Alert.alert('Phone verified', 'Your WhatsApp number has been verified.');
      onVerified();
      if (profile?.whatsapp_verified) setScreen('home');
    } catch (e) {
      setError(errorMessage(e, 'The WhatsApp code could not be verified.'));
    } finally {
      setBusy(false);
    }
  };

  // Backing out of a number change leaves the stored number untouched, so say
  // so rather than letting the user assume the change went through.
  const confirmLeave = () => {
    Alert.alert(
      'Number not changed',
      'Your other profile settings were saved, but your WhatsApp number was not changed because the code was not verified.',
      [
        { text: 'Keep verifying', style: 'cancel' },
        { text: 'Back to profile', onPress: () => setScreen('profile') },
      ],
    );
  };

  return (
    <Page
      title={isChange ? 'Verify new number' : 'Verify WhatsApp'}
      onBack={isChange ? confirmLeave : onBack}
    >
      {step === 'collect' ? (
        <>
          <Text style={styles.title}>Verify your WhatsApp</Text>
          <Text style={styles.subtitle}>
            Enter the WhatsApp number registered to your account. We’ll send a 6-digit code.
          </Text>
          <PhoneFields
            countryCode={countryCode}
            setCountryCode={setCountryCode}
            phone={phone}
            setPhone={setPhone}
          />
          {error ? <ErrorBox message={error} /> : null}
          <AuthButton title={busy ? 'Sending…' : 'Send WhatsApp code'} onPress={() => void sendCode()} busy={busy} />
          <Pressable onPress={() => setScreen('login')}>
            <Text style={styles.link}>Back to login</Text>
          </Pressable>
        </>
      ) : (
        <>
          <Text style={styles.title}>{isChange ? 'Verify new number' : 'Enter your code'}</Text>
          <Text style={styles.subtitle}>We sent a 6-digit code to +{fullPhone}.</Text>
          <Field
            label="6-digit code"
            value={otp}
            onChange={(value) => setOtp(cleanPhone(value).slice(0, 6))}
            placeholder="000000"
            keyboardType="number-pad"
          />
          {error ? <ErrorBox message={error} /> : null}
          <AuthButton title={busy ? 'Verifying…' : 'Verify code'} onPress={() => void verify()} busy={busy} />
          <Pressable
            onPress={() => {
              if (cooldown > 0) return;
              void sendCode();
            }}
            disabled={cooldown > 0}
          >
            <Text style={[styles.link, cooldown > 0 && styles.disabled]}>
              {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
            </Text>
          </Pressable>
          {/* The collect/switch-number and sign-out links belong to the
              re-verification flow only: during a number change the code is
              already bound to the new number, and the user is signed in. */}
          {isChange ? null : (
            <>
              <Pressable
                onPress={() => {
                  setStep('collect');
                  setOtp('');
                  setError('');
                  autoSent.current = false;
                }}
              >
                <Text style={styles.link}>Change WhatsApp number</Text>
              </Pressable>
              <Pressable onPress={() => setScreen('login')}>
                <Text style={styles.link}>Back to login</Text>
              </Pressable>
            </>
          )}
        </>
      )}
    </Page>
  );
}
