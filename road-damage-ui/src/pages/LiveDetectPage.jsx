import { useState, useRef, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import { API_BASE_URL, getWebSocketUrl } from "../utils/apiConfig";

const FRAME_INTERVAL_MS = 200; // ~5 FPS target
const MAX_FRAME_DIM = 640;
const JPEG_QUALITY = 0.75;
const STALE_TIMEOUT_MS = 1000;
const STABILITY_WINDOW = 5;
const STABILITY_MIN_HITS = 3;

const PRIORITY_RANK = {
  CLEAR: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

const PRIORITY_STYLES = {
  CLEAR: {
    color: "#1a3a6e",
    boxColor: "#1a3a6e",
    bg: "#f0f4ff",
    border: "#b0c4f5",
    label: "CLEAR",
    action: "No potholes detected",
  },
  LOW: {
    color: "#16a34a",
    boxColor: "#16a34a",
    bg: "#f0fdf4",
    border: "#86efac",
    label: "LOW",
    action: "Monitor",
  },
  MEDIUM: {
    color: "#b45309",
    boxColor: "#eab308",
    bg: "#fefce8",
    border: "#fde047",
    label: "MEDIUM",
    action: "Schedule Repair",
  },
  HIGH: {
    color: "#ea580c",
    boxColor: "#f97316",
    bg: "#fff7ed",
    border: "#fdba74",
    label: "HIGH",
    action: "Immediate Maintenance",
  },
  CRITICAL: {
    color: "#dc2626",
    boxColor: "#dc2626",
    bg: "#fef2f2",
    border: "#fca5a5",
    label: "CRITICAL",
    action: "Emergency Response Required",
  },
};

function computeStablePriority(history) {
  if (!history || history.length === 0) {
    return {
      stablePriority: "CLEAR",
      hasStableDetection: false,
      detectionHits: 0,
      recommendedAction: "No potholes detected",
    };
  }

  const detectionHits = history.filter((item) => item.pothole_count > 0).length;
  const hasStableDetection = detectionHits >= STABILITY_MIN_HITS;

  if (!hasStableDetection) {
    return {
      stablePriority: "CLEAR",
      hasStableDetection: false,
      detectionHits,
      recommendedAction:
        detectionHits > 0
          ? `Verifying detection (${detectionHits}/${STABILITY_MIN_HITS} frames)...`
          : "No potholes detected",
    };
  }

  // A priority warning must persist for at least 3 of the most recent 5 frames
  const levels = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
  let stablePriority = "LOW";
  for (const level of levels) {
    const rank = PRIORITY_RANK[level];
    const hitsAtOrAbove = history.filter(
      (item) => (PRIORITY_RANK[item.overall_priority] || 0) >= rank
    ).length;
    if (hitsAtOrAbove >= STABILITY_MIN_HITS) {
      stablePriority = level;
      break;
    }
  }

  return {
    stablePriority,
    hasStableDetection: true,
    detectionHits,
    recommendedAction: PRIORITY_STYLES[stablePriority]?.action || "Monitor",
  };
}

export default function LiveDetectPage() {
  const navigate = useNavigate();

  const videoRef = useRef(null);
  const overlayCanvasRef = useRef(null);
  const sendCanvasRef = useRef(null);
  const captureCanvasRef = useRef(null);

  const streamRef = useRef(null);
  const wsRef = useRef(null);
  const inFlightRef = useRef(false);
  const lastSentAtRef = useRef(0);
  const lastResponseAtRef = useRef(0);
  const recentFramesRef = useRef([]);
  const fpsTimestampsRef = useRef([]);
  const loopTimerRef = useRef(null);
  const staleTimerRef = useRef(null);
  const cameraActiveRef = useRef(false);

  const [healthLoading, setHealthLoading] = useState(true);
  const [modelStatus, setModelStatus] = useState({
    checked: false,
    loaded: true,
    error: "",
    modelPath: "",
  });

  const [cameraState, setCameraState] = useState("idle"); // idle | starting | active | permission-denied | unavailable | error
  const [cameraError, setCameraError] = useState("");
  const [facingMode, setFacingMode] = useState("environment");
  const [videoDevices, setVideoDevices] = useState([]);
  const [activeDeviceIndex, setActiveDeviceIndex] = useState(0);

  const [wsState, setWsState] = useState("disconnected"); // disconnected | connecting | connected | error | model-unavailable
  const [backendError, setBackendError] = useState("");

  const [liveStats, setLiveStats] = useState({
    inferenceMs: null,
    fps: 0,
    potholeCount: 0,
    rawPriority: "CLEAR",
    stablePriority: "CLEAR",
    hasStableDetection: false,
    recommendedAction: "Point camera at road surface",
    detectionHits: 0,
    staleCleared: false,
  });
  const [latestDetections, setLatestDetections] = useState([]);
  const [latestFrameDims, setLatestFrameDims] = useState({ width: 0, height: 0 });
  const [capturing, setCapturing] = useState(false);

  const clearOverlay = useCallback(() => {
    const canvas = overlayCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }, []);

  const drawDetections = useCallback(
    (detections, frameWidth, frameHeight) => {
      const canvas = overlayCanvasRef.current;
      const video = videoRef.current;
      if (!canvas || !video) return;

      const displayW = video.clientWidth;
      const displayH = video.clientHeight;
      if (!displayW || !displayH) return;

      if (canvas.width !== displayW || canvas.height !== displayH) {
        canvas.width = displayW;
        canvas.height = displayH;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      if (!detections || detections.length === 0 || !frameWidth || !frameHeight) {
        return;
      }

      const scaleX = canvas.width / frameWidth;
      const scaleY = canvas.height / frameHeight;

      detections.forEach((det) => {
        const [x1, y1, x2, y2] = det.bbox;
        const dx1 = x1 * scaleX;
        const dy1 = y1 * scaleY;
        const dw = (x2 - x1) * scaleX;
        const dh = (y2 - y1) * scaleY;

        const pStyle = PRIORITY_STYLES[det.priority] || PRIORITY_STYLES.LOW;
        const strokeColor = pStyle.boxColor;

        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = 3;
        ctx.strokeRect(dx1, dy1, dw, dh);

        // Subtle fill tint inside box
        ctx.fillStyle = `${strokeColor}22`;
        ctx.fillRect(dx1, dy1, dw, dh);

        const confPct = Math.round((det.confidence || 0) * 100);
        const label = `Pothole ${confPct}% • ${det.severity}`;

        ctx.font = "600 13px 'Noto Sans', sans-serif";
        const textWidth = ctx.measureText(label).width;
        const padX = 8;
        const boxH = 24;
        const labelY = dy1 >= boxH + 4 ? dy1 - boxH - 2 : dy1 + 2;
        const labelX = Math.max(0, Math.min(dx1, canvas.width - textWidth - padX * 2));

        ctx.fillStyle = strokeColor;
        ctx.fillRect(labelX, labelY, textWidth + padX * 2, boxH);

        ctx.fillStyle = "#ffffff";
        ctx.textBaseline = "middle";
        ctx.fillText(label, labelX + padX, labelY + boxH / 2);
      });
    },
    []
  );

  // Re-align overlay canvas whenever video element resizes
  useEffect(() => {
    const video = videoRef.current;
    if (!video || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (lastResponseAtRef.current && Date.now() - lastResponseAtRef.current <= STALE_TIMEOUT_MS) {
        drawDetections(latestDetections, latestFrameDims.width, latestFrameDims.height);
      } else {
        const canvas = overlayCanvasRef.current;
        if (canvas && video.clientWidth && video.clientHeight) {
          canvas.width = video.clientWidth;
          canvas.height = video.clientHeight;
        }
      }
    });
    observer.observe(video);
    return () => observer.disconnect();
  }, [drawDetections, latestDetections, latestFrameDims]);

  // Check backend /health for YOLO26 model status
  const checkBackendHealth = useCallback(async () => {
    setHealthLoading(true);
    setBackendError("");
    try {
      const res = await axios.get(`${API_BASE_URL}/health`, { timeout: 5000 });
      const data = res.data || {};
      const loaded = Boolean(data.model_loaded);
      setModelStatus({
        checked: true,
        loaded,
        error: data.model_error || (loaded ? "" : "YOLO26 checkpoint is required."),
        modelPath: data.model_path || "best_yolo26.pt",
      });
      if (!loaded) {
        setWsState("model-unavailable");
      } else if (cameraActiveRef.current && (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN)) {
        // Triggered on manual retry while camera is already running
        setWsState("disconnected");
      }
      return loaded;
    } catch (err) {
      setModelStatus({
        checked: true,
        loaded: false,
        error: "Unable to reach backend API. Verify FastAPI is running and YOLO26 model is loaded.",
        modelPath: "",
      });
      setBackendError("Backend service unreachable. Check that FastAPI is running.");
      return false;
    } finally {
      setHealthLoading(false);
    }
  }, []);

  useEffect(() => {
    checkBackendHealth();
  }, [checkBackendHealth]);

  const stopWebSocket = useCallback(() => {
    if (loopTimerRef.current) {
      clearInterval(loopTimerRef.current);
      loopTimerRef.current = null;
    }
    if (staleTimerRef.current) {
      clearInterval(staleTimerRef.current);
      staleTimerRef.current = null;
    }
    if (wsRef.current) {
      wsRef.current.onopen = null;
      wsRef.current.onmessage = null;
      wsRef.current.onerror = null;
      wsRef.current.onclose = null;
      try {
        wsRef.current.close();
      } catch {
        // ignore close error
      }
      wsRef.current = null;
    }
    inFlightRef.current = false;
  }, []);

  const stopCamera = useCallback(() => {
    cameraActiveRef.current = false;
    stopWebSocket();
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    recentFramesRef.current = [];
    fpsTimestampsRef.current = [];
    lastResponseAtRef.current = 0;
    setLatestDetections([]);
    clearOverlay();
    setCameraState("idle");
    setWsState((prev) => (prev === "model-unavailable" ? prev : "disconnected"));
    setLiveStats({
      inferenceMs: null,
      fps: 0,
      potholeCount: 0,
      rawPriority: "CLEAR",
      stablePriority: "CLEAR",
      hasStableDetection: false,
      recommendedAction: "Point camera at road surface",
      detectionHits: 0,
      staleCleared: false,
    });
  }, [clearOverlay, stopWebSocket]);

  const connectWebSocket = useCallback(() => {
    stopWebSocket();
    setBackendError("");
    setWsState("connecting");

    const wsUrl = getWebSocketUrl("/ws/live-detect");
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    ws.onopen = () => {
      if (wsRef.current !== ws) return;
      inFlightRef.current = false;
      setWsState("connected");
      setBackendError("");
    };

    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return;
      inFlightRef.current = false;

      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === "error") {
        if (msg.code === "model_unavailable") {
          setModelStatus((prev) => ({
            ...prev,
            checked: true,
            loaded: false,
            error: msg.message || "YOLO26 checkpoint is required.",
          }));
          setWsState("model-unavailable");
          setBackendError(msg.message || "YOLO26 checkpoint is required.");
        } else {
          setBackendError(msg.message || "Live detection error.");
        }
        return;
      }

      if (msg.type !== "detection_result") return;

      const now = Date.now();
      lastResponseAtRef.current = now;

      // Observed processing FPS over recent 2-second window
      fpsTimestampsRef.current = fpsTimestampsRef.current
        .filter((ts) => now - ts <= 2000)
        .concat(now);
      const timestamps = fpsTimestampsRef.current;
      let observedFps = 0;
      if (timestamps.length >= 2) {
        const spanSec = (timestamps[timestamps.length - 1] - timestamps[0]) / 1000;
        if (spanSec > 0) {
          observedFps = Number(((timestamps.length - 1) / spanSec).toFixed(1));
        }
      } else if (timestamps.length === 1) {
        observedFps = msg.inference_ms ? Number(Math.min(5, 1000 / Math.max(msg.inference_ms, FRAME_INTERVAL_MS)).toFixed(1)) : 1;
      }

      // Sliding window of last 5 frames for stability
      const nextHistory = [
        ...recentFramesRef.current,
        {
          pothole_count: msg.pothole_count || 0,
          overall_priority: msg.overall_priority || "CLEAR",
          recommended_action: msg.recommended_action || "No action needed",
        },
      ].slice(-STABILITY_WINDOW);
      recentFramesRef.current = nextHistory;

      const stability = computeStablePriority(nextHistory);
      const dets = Array.isArray(msg.detections) ? msg.detections : [];

      setLatestDetections(dets);
      setLatestFrameDims({
        width: msg.frame_width || 0,
        height: msg.frame_height || 0,
      });
      drawDetections(dets, msg.frame_width, msg.frame_height);

      setLiveStats({
        inferenceMs: msg.inference_ms ?? null,
        fps: observedFps,
        potholeCount: msg.pothole_count || 0,
        rawPriority: msg.overall_priority || "CLEAR",
        stablePriority: stability.stablePriority,
        hasStableDetection: stability.hasStableDetection,
        recommendedAction: stability.recommendedAction,
        detectionHits: stability.detectionHits,
        staleCleared: false,
      });
    };

    ws.onerror = () => {
      if (wsRef.current !== ws) return;
      inFlightRef.current = false;
      setWsState((prev) => (prev === "model-unavailable" ? prev : "error"));
      setBackendError((prev) => prev || "WebSocket connection error. Check backend availability.");
    };

    ws.onclose = () => {
      if (wsRef.current !== ws) return;
      inFlightRef.current = false;
      setWsState((prev) => (prev === "model-unavailable" ? prev : "disconnected"));
    };

    // Frame transmission loop: max ~5 FPS and strictly 1 in-flight frame at a time
    loopTimerRef.current = setInterval(() => {
      if (!cameraActiveRef.current) return;
      const socket = wsRef.current;
      const video = videoRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      if (inFlightRef.current) return;

      const now = performance.now();
      if (now - lastSentAtRef.current < FRAME_INTERVAL_MS) return;

      const srcW = video.videoWidth;
      const srcH = video.videoHeight;
      const scale = Math.min(1, MAX_FRAME_DIM / Math.max(srcW, srcH));
      const targetW = Math.max(1, Math.round(srcW * scale));
      const targetH = Math.max(1, Math.round(srcH * scale));

      let sendCanvas = sendCanvasRef.current;
      if (!sendCanvas) {
        sendCanvas = document.createElement("canvas");
        sendCanvasRef.current = sendCanvas;
      }
      sendCanvas.width = targetW;
      sendCanvas.height = targetH;

      const ctx = sendCanvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, targetW, targetH);

      inFlightRef.current = true;
      lastSentAtRef.current = now;

      sendCanvas.toBlob(
        (blob) => {
          if (!blob || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN || !cameraActiveRef.current) {
            inFlightRef.current = false;
            return;
          }
          try {
            wsRef.current.send(blob);
          } catch {
            inFlightRef.current = false;
          }
        },
        "image/jpeg",
        JPEG_QUALITY
      );
    }, 50);

    // Clear stale bounding boxes if no backend response for > 1 second
    staleTimerRef.current = setInterval(() => {
      if (!cameraActiveRef.current) return;
      if (
        lastResponseAtRef.current > 0 &&
        Date.now() - lastResponseAtRef.current > STALE_TIMEOUT_MS
      ) {
        clearOverlay();
        recentFramesRef.current = [];
        setLatestDetections([]);
        setLiveStats((prev) => ({
          ...prev,
          potholeCount: 0,
          rawPriority: "CLEAR",
          stablePriority: "CLEAR",
          hasStableDetection: false,
          detectionHits: 0,
          recommendedAction: "Waiting for fresh detection response...",
          staleCleared: true,
        }));
      }
    }, 200);
  }, [clearOverlay, drawDetections, stopWebSocket]);

  const startCamera = useCallback(
    async (overrideFacing = facingMode, overrideDeviceId = null) => {
      setCameraError("");
      setBackendError("");

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraState("unavailable");
        setCameraError("Camera API is not supported in this browser or requires HTTPS/localhost.");
        return;
      }

      setCameraState("starting");

      // Ensure previous stream is fully stopped before starting a new one
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }

      const modelReady = await checkBackendHealth();

      const videoConstraints = overrideDeviceId
        ? {
            deviceId: { exact: overrideDeviceId },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          }
        : {
            facingMode: { ideal: overrideFacing },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          };

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: false,
        });

        streamRef.current = stream;
        cameraActiveRef.current = true;
        setCameraState("active");

        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          try {
            await videoRef.current.play();
          } catch {
            // autoPlay handles playback
          }
        }

        // Refresh available video input devices after permission is granted
        try {
          const allDevices = await navigator.mediaDevices.enumerateDevices();
          const cams = allDevices.filter((d) => d.kind === "videoinput");
          setVideoDevices(cams);
          const activeTrack = stream.getVideoTracks()[0];
          const activeId = activeTrack?.getSettings()?.deviceId;
          if (activeId && cams.length > 0) {
            const idx = cams.findIndex((c) => c.deviceId === activeId);
            if (idx >= 0) setActiveDeviceIndex(idx);
          }
        } catch {
          // ignore device enumeration errors
        }

        if (modelReady) {
          connectWebSocket();
        }
      } catch (err) {
        cameraActiveRef.current = false;
        const name = err?.name || "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
          setCameraState("permission-denied");
          setCameraError("Camera permission was denied. Please allow camera access in your browser settings and retry.");
        } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
          setCameraState("unavailable");
          setCameraError("No camera device was found on this system.");
        } else if (name === "NotReadableError" || name === "TrackStartError") {
          setCameraState("unavailable");
          setCameraError("Camera is currently in use by another application.");
        } else {
          setCameraState("error");
          setCameraError(`Unable to access camera (${err?.message || "unknown error"}).`);
        }
      }
    },
    [checkBackendHealth, connectWebSocket, facingMode]
  );

  const handleSwitchCamera = useCallback(async () => {
    const nextFacing = facingMode === "environment" ? "user" : "environment";
    setFacingMode(nextFacing);

    if (videoDevices.length > 1) {
      const nextIdx = (activeDeviceIndex + 1) % videoDevices.length;
      setActiveDeviceIndex(nextIdx);
      await startCamera(nextFacing, videoDevices[nextIdx].deviceId);
    } else {
      await startCamera(nextFacing, null);
    }
  }, [activeDeviceIndex, facingMode, startCamera, videoDevices]);

  // Stop all media tracks and WebSocket on component unmount
  useEffect(() => {
    return () => {
      cameraActiveRef.current = false;
      if (loopTimerRef.current) clearInterval(loopTimerRef.current);
      if (staleTimerRef.current) clearInterval(staleTimerRef.current);
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, []);

  const handleCaptureAndReport = () => {
    const video = videoRef.current;
    if (!video || !liveStats.hasStableDetection || capturing) return;
    if (!video.videoWidth || !video.videoHeight) return;

    setCapturing(true);
    let capCanvas = captureCanvasRef.current;
    if (!capCanvas) {
      capCanvas = document.createElement("canvas");
      captureCanvasRef.current = capCanvas;
    }
    capCanvas.width = video.videoWidth;
    capCanvas.height = video.videoHeight;

    const ctx = capCanvas.getContext("2d");
    if (!ctx) {
      setCapturing(false);
      return;
    }
    ctx.drawImage(video, 0, 0, capCanvas.width, capCanvas.height);

    capCanvas.toBlob(
      (blob) => {
        if (!blob) {
          setCapturing(false);
          return;
        }
        const fileName = `live_pothole_${Date.now()}.jpg`;
        const file = new File([blob], fileName, { type: "image/jpeg" });
        const snapshotMeta = {
          pothole_count: liveStats.potholeCount,
          overall_priority: liveStats.stablePriority,
          recommended_action: liveStats.recommendedAction,
          captured_at: new Date().toISOString(),
        };

        stopCamera();
        navigate("/detect", {
          state: {
            preloadedFile: file,
            preloadedFilename: fileName,
            liveDetectionMeta: snapshotMeta,
          },
        });
      },
      "image/jpeg",
      0.92
    );
  };

  const priorityCfg = PRIORITY_STYLES[liveStats.stablePriority] || PRIORITY_STYLES.CLEAR;

  const wsBadge = {
    connected: { text: "WS Connected", cls: "ws-badge-ok" },
    connecting: { text: "Connecting WS...", cls: "ws-badge-warn" },
    disconnected: { text: "WS Disconnected", cls: "ws-badge-idle" },
    "model-unavailable": { text: "Model Unavailable", cls: "ws-badge-err" },
    error: { text: "Connection Error", cls: "ws-badge-err" },
  }[wsState] || { text: "WS Disconnected", cls: "ws-badge-idle" };

  return (
    <main id="main-content" className="page-wrapper">
      <div className="page-header">
        <div className="breadcrumb">🏠 Home › Live Detection</div>
        <h1 className="page-title">Live Road Pothole Detection</h1>
        <p className="page-subtitle">
          Real-time browser camera inference powered by single-model YOLO26 over WebSocket. Frames stay in memory unless you choose Capture &amp; Report.
        </p>
      </div>

      {/* Model / Backend alerts */}
      {!healthLoading && !modelStatus.loaded && (
        <div className="live-alert live-alert-error" role="alert">
          <div className="live-alert-icon">⚠️</div>
          <div className="live-alert-body">
            <strong>YOLO26 Model Unavailable:</strong> {modelStatus.error}
          </div>
          <button className="live-retry-btn" onClick={checkBackendHealth}>
            ↻ Retry Health Check
          </button>
        </div>
      )}

      {((backendError && modelStatus.loaded) || (cameraState === "active" && wsState === "disconnected" && modelStatus.loaded)) && (
        <div className="live-alert live-alert-warn" role="alert">
          <div className="live-alert-icon">🔌</div>
          <div className="live-alert-body">
            <strong>WebSocket Status:</strong> {backendError || "Disconnected from /ws/live-detect."}
          </div>
          {cameraState === "active" && (
            <button className="live-retry-btn" onClick={connectWebSocket}>
              ↻ Reconnect WS
            </button>
          )}
        </div>
      )}

      <div className="live-layout">
        {/* LEFT: Video + Overlay + Controls */}
        <div className="live-stage-panel">
          <div className="form-card">
            <div className="form-card-header">
              <span className="form-card-icon">🎥</span>
              <span>Live Camera Feed</span>
              <span className={`ws-status-pill ${wsBadge.cls}`}>{wsBadge.text}</span>
            </div>

            <div className="live-viewport-wrap">
              {/* Video and aligned overlay canvas */}
              <div
                className="live-video-container"
                style={{ display: cameraState === "active" ? "block" : "none" }}
              >
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  onLoadedMetadata={() => {
                    const v = videoRef.current;
                    const c = overlayCanvasRef.current;
                    if (v && c && v.clientWidth && v.clientHeight) {
                      c.width = v.clientWidth;
                      c.height = v.clientHeight;
                    }
                  }}
                  className="live-video-el"
                />
                <canvas ref={overlayCanvasRef} className="live-overlay-canvas" />

                {liveStats.hasStableDetection && (
                  <div
                    className="live-hud-priority"
                    style={{
                      background: priorityCfg.color,
                    }}
                  >
                    <span>
                      {liveStats.stablePriority} • {liveStats.potholeCount} Pothole
                      {liveStats.potholeCount === 1 ? "" : "s"}
                    </span>
                  </div>
                )}
              </div>

              {cameraState !== "active" && (
                <div className="live-placeholder">
                  {cameraState === "starting" ? (
                    <>
                      <div className="live-ph-icon">⏳</div>
                      <div className="live-ph-title">Starting Camera…</div>
                      <div className="live-ph-sub">
                        Requesting camera access (video only, rear camera preferred on mobile).
                      </div>
                    </>
                  ) : cameraState === "permission-denied" ? (
                    <>
                      <div className="live-ph-icon">🚫</div>
                      <div className="live-ph-title">Camera Permission Denied</div>
                      <div className="live-ph-sub">{cameraError}</div>
                    </>
                  ) : cameraState === "unavailable" || cameraState === "error" ? (
                    <>
                      <div className="live-ph-icon">📷</div>
                      <div className="live-ph-title">Camera Unavailable</div>
                      <div className="live-ph-sub">{cameraError}</div>
                    </>
                  ) : (
                    <>
                      <div className="live-ph-icon">🛣️</div>
                      <div className="live-ph-title">Ready for Live Road Scanning</div>
                      <div className="live-ph-sub">
                        Start your camera to stream compressed frames (~5 FPS, max 640px) to YOLO26 for real-time bounding boxes and severity scoring.
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Camera & Capture Controls */}
            <div className="live-controls-bar">
              {cameraState !== "active" ? (
                <button
                  className="btn-live-primary"
                  onClick={() => startCamera(facingMode, null)}
                  disabled={cameraState === "starting"}
                >
                  {cameraState === "starting" ? "⏳ Starting…" : "▶ Start Camera"}
                </button>
              ) : (
                <>
                  <button className="btn-live-stop" onClick={stopCamera}>
                    ⏹ Stop Camera
                  </button>
                  <button className="btn-live-switch" onClick={handleSwitchCamera}>
                    🔄 Switch Camera
                  </button>
                  <button
                    className={`btn-live-capture ${
                      liveStats.hasStableDetection ? "btn-live-capture-ready" : ""
                    }`}
                    onClick={handleCaptureAndReport}
                    disabled={!liveStats.hasStableDetection || capturing}
                    title={
                      liveStats.hasStableDetection
                        ? "Capture current frame and open /detect reporting form"
                        : "Wait for a stable detection (3 of last 5 frames)"
                    }
                  >
                    {capturing ? "⏳ Capturing…" : "📸 Capture & Report"}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {/* RIGHT: Telemetry, Stability & Detections */}
        <div className="live-telemetry-panel">
          {/* Overall Priority Card */}
          <div
            className="form-card live-priority-card"
            style={{ borderColor: priorityCfg.border }}
          >
            <div
              className="live-priority-banner"
              style={{ background: priorityCfg.color }}
            >
              <div>
                <div className="lpb-eyebrow">STABLE ROAD PRIORITY (3-OF-5 FILTER)</div>
                <div className="lpb-value">{liveStats.stablePriority}</div>
              </div>
              <div className="lpb-count-pill">
                {liveStats.potholeCount} Detected
              </div>
            </div>

            <div className="live-priority-body" style={{ background: priorityCfg.bg }}>
              <div className="live-action-row">
                <span className="lar-label">Recommended Action:</span>
                <strong style={{ color: priorityCfg.color }}>
                  {liveStats.recommendedAction}
                </strong>
              </div>
              <div className="live-stability-note">
                Stability window: <strong>{liveStats.detectionHits}/{STABILITY_WINDOW}</strong> recent frames with detections
                {liveStats.staleCleared && " • Stale boxes cleared (>1s timeout)"}
              </div>
            </div>
          </div>

          {/* Performance & Connection Metrics */}
          <div className="form-card">
            <div className="form-card-header">
              <span className="form-card-icon">📊</span>
              <span>Stream &amp; Model Telemetry</span>
            </div>
            <div className="live-metrics-grid">
              <div className="live-metric">
                <div className="lm-label">WebSocket</div>
                <div className="lm-val">{wsBadge.text}</div>
              </div>
              <div className="live-metric">
                <div className="lm-label">Inference Time</div>
                <div className="lm-val">
                  {liveStats.inferenceMs !== null ? `${liveStats.inferenceMs} ms` : "—"}
                </div>
              </div>
              <div className="live-metric">
                <div className="lm-label">Observed FPS</div>
                <div className="lm-val">
                  {cameraState === "active" ? `${liveStats.fps} FPS` : "—"}
                </div>
              </div>
              <div className="live-metric">
                <div className="lm-label">Frame Detections</div>
                <div className="lm-val">{liveStats.potholeCount}</div>
              </div>
            </div>
          </div>

          {/* Current Frame Detections List */}
          <div className="form-card">
            <div className="form-card-header">
              <span className="form-card-icon">🎯</span>
              <span>Active Detections</span>
            </div>
            <div className="live-det-list">
              {latestDetections.length === 0 ? (
                <div className="live-det-empty">
                  {cameraState === "active"
                    ? "No potholes detected in current frame."
                    : "Start camera to inspect live pothole detections."}
                </div>
              ) : (
                latestDetections.map((det, idx) => {
                  const pCfg = PRIORITY_STYLES[det.priority] || PRIORITY_STYLES.LOW;
                  return (
                    <div className="live-det-item" key={idx}>
                      <div
                        className="live-det-dot"
                        style={{ background: pCfg.boxColor }}
                      />
                      <div className="live-det-info">
                        <div className="live-det-title">
                          Pothole #{idx + 1} —{" "}
                          <strong>{Math.round(det.confidence * 100)}%</strong> •{" "}
                          {det.severity}
                        </div>
                        <div className="live-det-sub">
                          Score: {det.score} • Priority:{" "}
                          <span style={{ color: pCfg.color, fontWeight: 700 }}>
                            {det.priority}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Privacy & Workflow Reminder */}
          <div className="live-privacy-note">
            <strong>Reporting Policy:</strong> Live video frames are processed in memory only and are never saved or submitted automatically. Click <em>Capture &amp; Report</em> after a stable detection to preload one snapshot into the official reporting form, where you will confirm GPS location and complete OTP verification.
          </div>
        </div>
      </div>

      <style>{`
        .live-layout {
          display: grid;
          grid-template-columns: 1.45fr 1fr;
          gap: 1.5rem;
          align-items: start;
        }
        .live-alert {
          display: flex;
          align-items: center;
          gap: 0.75rem;
          padding: 0.9rem 1.15rem;
          border-radius: var(--radius, 8px);
          margin-bottom: 1.25rem;
          font-size: 0.88rem;
          flex-wrap: wrap;
        }
        .live-alert-error {
          background: #fef2f2;
          border: 1px solid #fca5a5;
          border-left: 4px solid #dc2626;
          color: #991b1b;
        }
        .live-alert-warn {
          background: #fffbeb;
          border: 1px solid #fcd34d;
          border-left: 4px solid #d97706;
          color: #92400e;
        }
        .live-alert-icon { font-size: 1.2rem; flex-shrink: 0; }
        .live-alert-body { flex: 1; min-width: 220px; }
        .live-retry-btn {
          background: var(--gov-blue, #003366);
          color: #fff;
          border: none;
          padding: 0.45rem 0.85rem;
          border-radius: 6px;
          cursor: pointer;
          font-size: 0.8rem;
          font-weight: 600;
          font-family: inherit;
        }

        .ws-status-pill {
          margin-left: auto;
          font-size: 0.72rem;
          font-weight: 700;
          padding: 0.2rem 0.65rem;
          border-radius: 999px;
          letter-spacing: 0.02em;
        }
        .ws-badge-ok { background: #16a34a; color: #fff; }
        .ws-badge-warn { background: #eab308; color: #1a1a2e; }
        .ws-badge-idle { background: rgba(255,255,255,0.2); color: #e2e8f0; }
        .ws-badge-err { background: #dc2626; color: #fff; }

        .live-viewport-wrap {
          background: #0b1320;
          position: relative;
        }
        .live-video-container {
          position: relative;
          width: 100%;
          background: #000;
          overflow: hidden;
        }
        .live-video-el {
          width: 100%;
          height: auto;
          display: block;
          max-height: 540px;
        }
        .live-overlay-canvas {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          pointer-events: none;
        }
        .live-hud-priority {
          position: absolute;
          top: 12px;
          left: 12px;
          color: #fff;
          font-size: 0.8rem;
          font-weight: 800;
          padding: 0.35rem 0.8rem;
          border-radius: 999px;
          box-shadow: 0 2px 10px rgba(0,0,0,0.35);
          letter-spacing: 0.04em;
          pointer-events: none;
        }
        .live-placeholder {
          min-height: 340px;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          text-align: center;
          padding: 2.5rem 1.5rem;
          color: #cbd5e1;
        }
        .live-ph-icon { font-size: 3rem; margin-bottom: 0.75rem; }
        .live-ph-title { font-size: 1.1rem; font-weight: 700; color: #fff; margin-bottom: 0.4rem; }
        .live-ph-sub { font-size: 0.85rem; color: #94a3b8; max-width: 440px; line-height: 1.5; }

        .live-controls-bar {
          display: flex;
          flex-wrap: wrap;
          gap: 0.75rem;
          padding: 1rem 1.25rem;
          background: var(--light-grey, #F0F2F5);
          border-top: 1px solid var(--border, #DDE1E7);
        }
        .btn-live-primary,
        .btn-live-stop,
        .btn-live-switch,
        .btn-live-capture {
          padding: 0.7rem 1.2rem;
          border-radius: var(--radius, 8px);
          font-weight: 700;
          font-size: 0.88rem;
          cursor: pointer;
          font-family: inherit;
          border: none;
          transition: all 0.2s;
          min-height: 44px;
        }
        .btn-live-primary {
          background: var(--gov-blue, #003366);
          color: #fff;
          flex: 1;
        }
        .btn-live-primary:hover:not(:disabled) { background: var(--gov-blue-light, #004080); }
        .btn-live-stop {
          background: #fff;
          color: #dc2626;
          border: 1.5px solid #dc2626;
        }
        .btn-live-stop:hover { background: #fef2f2; }
        .btn-live-switch {
          background: #fff;
          color: var(--gov-blue, #003366);
          border: 1.5px solid var(--gov-blue, #003366);
        }
        .btn-live-switch:hover { background: #eef4ff; }
        .btn-live-capture {
          margin-left: auto;
          background: #94a3b8;
          color: #fff;
        }
        .btn-live-capture:disabled { cursor: not-allowed; opacity: 0.75; }
        .btn-live-capture-ready {
          background: var(--saffron, #FF6600);
          box-shadow: 0 3px 12px rgba(255, 102, 0, 0.35);
        }
        .btn-live-capture-ready:hover:not(:disabled) {
          background: var(--saffron-light, #FF8C33);
        }

        .live-priority-card { border-width: 2px; }
        .live-priority-banner {
          color: #fff;
          padding: 1rem 1.25rem;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 1rem;
        }
        .lpb-eyebrow { font-size: 0.68rem; opacity: 0.88; letter-spacing: 0.06em; font-weight: 700; }
        .lpb-value { font-size: 1.35rem; font-weight: 800; letter-spacing: 0.04em; }
        .lpb-count-pill {
          background: rgba(255,255,255,0.2);
          border: 1.5px solid rgba(255,255,255,0.45);
          padding: 0.35rem 0.85rem;
          border-radius: 999px;
          font-size: 0.82rem;
          font-weight: 700;
          white-space: nowrap;
        }
        .live-priority-body { padding: 0.9rem 1.25rem; }
        .live-action-row { font-size: 0.88rem; margin-bottom: 0.35rem; display: flex; gap: 0.4rem; flex-wrap: wrap; }
        .lar-label { color: var(--text-mid, #4A5568); }
        .live-stability-note { font-size: 0.76rem; color: var(--text-light, #718096); }

        .live-metrics-grid {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 1px;
          background: var(--border, #DDE1E7);
        }
        .live-metric {
          background: #fff;
          padding: 0.85rem 1rem;
        }
        .lm-label {
          font-size: 0.7rem;
          text-transform: uppercase;
          letter-spacing: 0.04em;
          color: var(--text-light, #718096);
          margin-bottom: 0.2rem;
        }
        .lm-val {
          font-size: 0.95rem;
          font-weight: 700;
          color: var(--text-dark, #1A1A2E);
        }

        .live-det-list {
          padding: 0.75rem 1rem;
          display: flex;
          flex-direction: column;
          gap: 0.6rem;
          max-height: 260px;
          overflow-y: auto;
        }
        .live-det-empty {
          text-align: center;
          font-size: 0.84rem;
          color: var(--text-light, #718096);
          padding: 1.25rem 0.5rem;
        }
        .live-det-item {
          display: flex;
          align-items: center;
          gap: 0.75rem;
          padding: 0.6rem 0.75rem;
          background: var(--off-white, #F8F9FA);
          border: 1px solid var(--border, #DDE1E7);
          border-radius: 6px;
        }
        .live-det-dot {
          width: 12px;
          height: 12px;
          border-radius: 50%;
          flex-shrink: 0;
        }
        .live-det-title { font-size: 0.85rem; color: var(--text-dark, #1A1A2E); }
        .live-det-sub { font-size: 0.75rem; color: var(--text-mid, #4A5568); margin-top: 0.1rem; }

        .live-privacy-note {
          background: #f8fafc;
          border: 1px solid var(--border, #DDE1E7);
          border-left: 3px solid var(--gov-blue, #003366);
          border-radius: var(--radius, 8px);
          padding: 0.85rem 1rem;
          font-size: 0.78rem;
          color: var(--text-mid, #4A5568);
          line-height: 1.5;
        }

        @media (max-width: 960px) {
          .live-layout { grid-template-columns: 1fr; }
        }
        @media (max-width: 600px) {
          .live-controls-bar { flex-direction: column; }
          .btn-live-capture { margin-left: 0; }
        }
      `}</style>
    </main>
  );
}
