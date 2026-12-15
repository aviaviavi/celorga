# On-device dictation in Celorga for iOS

The iOS app's dictation button can transcribe on the phone with these
components.

## FluidAudio (linked into the app)

- FluidAudio v0.18.7, commit `a4a2679591e9c9c2fa73c417f60c5cdc1930bdfb`, from
  <https://github.com/FluidInference/FluidAudio>, under the Apache License 2.0.
  The adjacent `LICENSE-FluidAudio` file contains the license text.
- FluidAudio includes third-party code under its own licenses. Their texts are
  in the `ThirdPartyLicenses` directory of the FluidAudio repository at that
  commit.

Celorga uses FluidAudio's library only. It does not include code from the
Fluid Voice application, which is a separate GPL-3.0 project.

## Parakeet speech model (downloaded on request, not bundled)

- NVIDIA Parakeet TDT 0.6B v2, <https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2>,
  under the Creative Commons Attribution 4.0 International license (CC BY 4.0).
- Core ML conversion by Fluid Inference,
  <https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v2-coreml>, under
  the same license.

The app downloads the model from Hugging Face to the phone only after the
person asks for it, and names the model and its license in Settings. Audio and
transcripts stay on the phone.
