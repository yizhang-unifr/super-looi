//! Streaming, bounded mono PCM16 conversion. No audio is persisted.

pub const CAPTURE_RATE: u32 = 16_000;
pub const PLAYBACK_RATE: u32 = 24_000;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub const PACKET_SAMPLES: usize = 320;
pub const MAX_CAPTURE_PACKETS: usize = 25;
pub const MAX_PLAYBACK_SAMPLES: usize = PLAYBACK_RATE as usize * 5;

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub fn encode_sample(sample: f32) -> [u8; 2] {
    let sample = if sample.is_finite() { sample } else { 0.0 };
    let value = (sample.clamp(-1.0, 1.0) * 32768.0)
        .round()
        .clamp(-32768.0, 32767.0) as i16;
    value.to_le_bytes()
}

/// Continuous linear interpolation keeps chunk boundaries and fractional phase.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub struct Resampler {
    previous: Option<f32>,
    position: u64,
    next_output: f64,
    step: f64,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
impl Resampler {
    pub fn new(input_rate: u32) -> Self {
        Self::with_rates(input_rate, CAPTURE_RATE)
    }

    pub fn with_rates(input_rate: u32, output_rate: u32) -> Self {
        Self {
            previous: None,
            position: 0,
            next_output: 0.0,
            step: input_rate.max(1) as f64 / output_rate.max(1) as f64,
        }
    }

    pub fn push(&mut self, samples: &[f32], output: &mut Vec<u8>) {
        for &sample in samples {
            let current = if sample.is_finite() {
                sample.clamp(-1.0, 1.0)
            } else {
                0.0
            };
            match self.previous {
                None => {
                    output.extend_from_slice(&encode_sample(current));
                    self.next_output = self.step;
                }
                Some(previous) => {
                    while self.next_output <= self.position as f64 {
                        let fraction = (self.next_output - (self.position - 1) as f64) as f32;
                        output.extend_from_slice(&encode_sample(
                            previous + (current - previous) * fraction,
                        ));
                        self.next_output += self.step;
                    }
                }
            }
            self.previous = Some(current);
            self.position += 1;
        }
    }
}

/// Resample mono `[-1.0, 1.0]` f32 audio into mono PCM16LE bytes at `output_rate`.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub fn resample_to_pcm16(samples: &[f32], input_rate: u32, output_rate: u32) -> Vec<u8> {
    if samples.is_empty() {
        return Vec::new();
    }
    let estimated_samples = ((samples.len() as f64) * (output_rate.max(1) as f64)
        / (input_rate.max(1) as f64))
        .ceil() as usize
        + 4;
    let mut output = Vec::with_capacity(estimated_samples * 2);
    let mut resampler = Resampler::with_rates(input_rate, output_rate);
    resampler.push(samples, &mut output);
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saturation_and_non_finite_are_safe() {
        assert_eq!(encode_sample(-2.0), i16::MIN.to_le_bytes());
        assert_eq!(encode_sample(2.0), i16::MAX.to_le_bytes());
        assert_eq!(encode_sample(f32::NAN), [0, 0]);
    }

    #[test]
    fn resampling_is_independent_of_callback_boundaries() {
        let source: Vec<f32> = (0..4_800).map(|n| (n as f32 / 70.0).sin()).collect();
        let mut all = Vec::new();
        Resampler::new(48_000).push(&source, &mut all);
        let mut chunks = Vec::new();
        let mut resampler = Resampler::new(48_000);
        for chunk in source.chunks(137) {
            resampler.push(chunk, &mut chunks);
        }
        assert_eq!(all, chunks);
        assert_eq!(all.len(), 1_600 * 2);
    }

    #[test]
    fn same_rate_preserves_signed_pcm_values() {
        let mut bytes = Vec::new();
        Resampler::new(16_000).push(&[-1.0, 0.0, 0.5, 1.0], &mut bytes);
        assert_eq!(bytes, [0, 128, 0, 0, 0, 64, 255, 127]);
    }

    #[test]
    fn resample_to_playback_rate_handles_vits_upsample_and_supertonic_downsample() {
        let vits_1s: Vec<f32> = (0..22_050).map(|n| (n as f32 / 35.0).sin() * 0.5).collect();
        let upsampled = resample_to_pcm16(&vits_1s, 22_050, PLAYBACK_RATE);
        let upsampled_samples = upsampled.len() / 2;
        assert!(
            (23_998..=24_002).contains(&upsampled_samples),
            "expected ~24000 samples from 22050 Hz, got {upsampled_samples}"
        );

        let supertonic_1s: Vec<f32> = (0..44_100).map(|n| (n as f32 / 70.0).sin() * 0.5).collect();
        let downsampled = resample_to_pcm16(&supertonic_1s, 44_100, PLAYBACK_RATE);
        let downsampled_samples = downsampled.len() / 2;
        assert!(
            (23_998..=24_002).contains(&downsampled_samples),
            "expected ~24000 samples from 44100 Hz, got {downsampled_samples}"
        );

        assert!(resample_to_pcm16(&[], 22_050, PLAYBACK_RATE).is_empty());
    }
}
