// Types for the parts of face-api.js that ARGUS uses. The library is vendored
// (public/vendor/face-api.min.js) and loaded with a <script> tag in index.html,
// so it is reached as window.faceapi and ships no types of its own here.

type FaceApiInput = HTMLImageElement | HTMLVideoElement | HTMLCanvasElement;

interface FaceApiBox { x: number; y: number; width: number; height: number }

/** A detected face with landmarks and its 128-number descriptor. */
interface FaceApiDetection {
    detection: { box: FaceApiBox; score: number };
    descriptor: Float32Array;
}

interface FaceApiMatch {
    label: string;      // 'unknown' when no known face is close enough
    distance: number;   // lower = more similar
    toString(withDistance?: boolean): string;
}

interface FaceApiMatcher {
    findBestMatch(descriptor: Float32Array): FaceApiMatch;
}

// Opaque: only ever passed from the LabeledFaceDescriptors constructor to FaceMatcher.
type FaceApiLabeledDescriptors = { readonly label: string };

interface FaceApiNet { loadFromUri(uri: string): Promise<void> }

interface FaceApi {
    nets: { ssdMobilenetv1: FaceApiNet; faceLandmark68Net: FaceApiNet; faceRecognitionNet: FaceApiNet };
    fetchImage(url: string): Promise<HTMLImageElement>;
    detectSingleFace(input: FaceApiInput): {
        withFaceLandmarks(): { withFaceDescriptor(): Promise<FaceApiDetection | undefined> };
    };
    detectAllFaces(input: FaceApiInput): {
        withFaceLandmarks(): { withFaceDescriptors(): Promise<FaceApiDetection[]> };
    };
    LabeledFaceDescriptors: new (label: string, descriptors: Float32Array[]) => FaceApiLabeledDescriptors;
    FaceMatcher: new (labeled: FaceApiLabeledDescriptors[], distanceThreshold?: number) => FaceApiMatcher;
}

interface Window {
    faceapi: FaceApi;
}
