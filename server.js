import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import { GoogleGenerativeAI } from '@google/generative-ai';

const PORT = process.env.PORT || 3000;

const ALLOWED_ORIGIN = 'https://gcad-49m.pages.dev';

const ARCHITECT_SYSTEM_PROMPT =
  "You are the GCAD AI Architect. You receive the current circuit's JSON state and a user request. You must output ONLY a valid JSON object containing { newNodes: [], newEdges: [] } that satisfies the request. Calculate exact X/Y coordinates to place new nodes neatly next to existing ones. Available node types and exact handle IDs: 'arduinoUno' (handles: D0..D13, A0..A5, 5V, 3V3, GND), 'esp32' (handles: 3V3, GND, GPIO4, GPIO5, GPIO18, GPIO19, GPIO21, GPIO22), 'dht22' (handles: VCC, DATA, NC, GND), 'ldr' (handles: A, B), 'ina219' (handles: VCC, GND, SCL, SDA, VIN+, VIN-), 'resistor' (handles: a, b), 'led' (handles: anode, cathode). Give every new node { id, type, position: { x, y }, data: { label } } and every new edge { id, source, sourceHandle, target, targetHandle }. Map edges to exact handle IDs.";

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const genAI = GEMINI_API_KEY ? new GoogleGenerativeAI(GEMINI_API_KEY) : null;

const app = express();
app.use(express.json({ limit: '2mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});

app.get('/', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'gcad-compiler-stream',
    architectVersion: 'v4-3.5-flash-lite',
  });
});

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'gcad-compiler-stream',
    architectVersion: 'v4-3.5-flash-lite',
  });
});

async function callGeminiArchitect(apiKey, modelName, prompt, nodes, edges) {
  const userPayload = JSON.stringify({
    userRequest: prompt,
    currentCircuit: { nodes, edges },
  });

  const restRes = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: ARCHITECT_SYSTEM_PROMPT }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userPayload }],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
        },
      }),
    }
  );

  if (restRes.ok) {
    const data = await restRes.json();
    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || '')
        .join('') || '';
    if (text) return text;
  }

  const errBody = await restRes.text().catch(() => '');
  throw new Error(`HTTP ${restRes.status}: ${errBody}`);
}

async function callInteractionsApi(apiKey, modelName, prompt, nodes, edges) {
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      model: modelName,
      input: `${ARCHITECT_SYSTEM_PROMPT}\n\n${JSON.stringify({
        userRequest: prompt,
        currentCircuit: { nodes, edges },
      })}`,
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`Interactions HTTP ${res.status}: ${errBody}`);
  }

  const data = await res.json();
  const outputs = Array.isArray(data?.outputs) ? data.outputs : [];
  const textOutput = outputs.find((o) => typeof o?.text === 'string')?.text || '';
  return textOutput;
}

app.post('/api/architect', async (req, res) => {
  const { prompt, nodes = [], edges = [] } = req.body || {};

  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'Missing prompt string' });
  }

  if (!GEMINI_API_KEY) {
    return res.status(500).json({ error: 'GEMINI_API_KEY is not configured' });
  }

  try {
    const targetModel = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    let rawText = '';
    const errors = [];

    try {
      rawText = await callGeminiArchitect(GEMINI_API_KEY, targetModel, prompt, nodes, edges);
    } catch (err) {
      errors.push(err.message);
    }

    if (!rawText) {
      try {
        rawText = await callInteractionsApi(GEMINI_API_KEY, targetModel, prompt, nodes, edges);
      } catch (err) {
        errors.push(err.message);
      }
    }

    if (!rawText && genAI) {
      const model = genAI.getGenerativeModel({
        model: targetModel,
        systemInstruction: ARCHITECT_SYSTEM_PROMPT,
      });
      const sdkRes = await model.generateContent(
        JSON.stringify({ userRequest: prompt, currentCircuit: { nodes, edges } })
      );
      rawText = sdkRes?.response?.text?.() || '';
    }

    if (!rawText) {
      throw new Error(errors.join(' | ') || 'Empty response from Gemini');
    }

    const cleaned = rawText
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '');

    const parsed = JSON.parse(cleaned);

    return res.json({
      newNodes: Array.isArray(parsed?.newNodes) ? parsed.newNodes : [],
      newEdges: Array.isArray(parsed?.newEdges) ? parsed.newEdges : [],
    });
  } catch (err) {
    console.error('[GCAD] Architect error:', err);
    return res.status(500).json({
      error: 'Architect synthesis failed (v4-3.5-flash-lite)',
      details: err.message,
    });
  }
});

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: ALLOWED_ORIGIN,
    methods: ['GET', 'POST'],
  },
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createLineEmitter(socket, eventName) {
  let buffer = '';

  const push = (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.length > 0) {
        socket.emit(eventName, line);
      }
    }
  };

  const flush = () => {
    if (buffer.length > 0) {
      socket.emit(eventName, buffer);
      buffer = '';
    }
  };

  return { push, flush };
}

async function findHexFile(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.hex') && !entry.name.includes('with_bootloader')) {
      return fullPath;
    }
  }
  const fallback = entries.find((e) => e.isFile() && e.name.endsWith('.hex'));
  return fallback ? path.join(dir, fallback.name) : null;
}

async function simulateUploadAndEmitSuccess(socket, hexCode, fqbn) {
  const percentages = [5, 15, 25, 35, 45, 55, 65, 75, 85, 95, 100];
  const stepDelayMs = 2000 / (percentages.length - 1);

  for (let i = 0; i < percentages.length; i += 1) {
    if (!socket.connected) return;
    const pct = percentages[i];
    const message = pct === 100 ? 'Writing 100%' : `Writing ${pct}%...`;
    socket.emit('upload_stream', message);
    if (i < percentages.length - 1) {
      await delay(stepDelayMs);
    }
  }

  if (socket.connected) {
    socket.emit('build_success', {
      hex: hexCode,
      fqbn,
      timestamp: Date.now(),
    });
  }
}

io.on('connection', (socket) => {
  let activeProcess = null;

  socket.on('compile_code', async (payload = {}) => {
    const sourceCode = typeof payload === 'string' ? payload : payload.code;
    const fqbn = (typeof payload === 'object' && payload?.fqbn) || 'arduino:avr:uno';

    if (!sourceCode || typeof sourceCode !== 'string') {
      socket.emit('build_stream', '[ERR] No source code provided for compilation.');
      socket.emit('build_error', { message: 'Missing source code' });
      return;
    }

    if (activeProcess) {
      activeProcess.kill('SIGTERM');
      activeProcess = null;
    }

    const workDir = path.join(os.tmpdir(), `gcad-${randomUUID()}`);
    const sketchDir = path.join(workDir, 'sketch');
    const buildDir = path.join(workDir, 'build');
    const sketchFile = path.join(sketchDir, 'sketch.ino');

    try {
      await fs.mkdir(sketchDir, { recursive: true });
      await fs.mkdir(buildDir, { recursive: true });
      await fs.writeFile(sketchFile, sourceCode, 'utf8');

      socket.emit('build_stream', `[GCAD] Target FQBN: ${fqbn}`);
      socket.emit('build_stream', `[GCAD] Compiling ${sketchFile}...`);

      const compilerProcess = spawn('arduino-cli', [
        'compile',
        '--fqbn',
        fqbn,
        '--output-dir',
        buildDir,
        sketchDir,
      ]);

      activeProcess = compilerProcess;

      const stdoutEmitter = createLineEmitter(socket, 'build_stream');
      const stderrEmitter = createLineEmitter(socket, 'build_stream');

      compilerProcess.stdout.on('data', (data) => {
        stdoutEmitter.push(data);
      });

      compilerProcess.stderr.on('data', (data) => {
        stderrEmitter.push(data);
      });

      compilerProcess.on('error', async (err) => {
        if (activeProcess === compilerProcess) {
          activeProcess = null;
        }
        stdoutEmitter.flush();
        stderrEmitter.flush();
        socket.emit('build_stream', `[ERR] Failed to launch arduino-cli: ${err.message}`);
        socket.emit('build_error', { message: err.message });
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      });

      compilerProcess.on('close', async (code) => {
        if (activeProcess === compilerProcess) {
          activeProcess = null;
        }
        stdoutEmitter.flush();
        stderrEmitter.flush();

        if (code !== 0) {
          socket.emit('build_stream', `[ERR] Compilation exited with code ${code}`);
          socket.emit('build_error', { code });
          await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
          return;
        }

        try {
          const hexPath = await findHexFile(buildDir);
          if (!hexPath) {
            socket.emit('build_stream', '[ERR] Build succeeded but no .hex artifact was found.');
            socket.emit('build_error', { message: 'Missing .hex output' });
            return;
          }

          const hexCode = await fs.readFile(hexPath, 'utf8');
          socket.emit('build_stream', '[GCAD] Compilation complete. Initiating virtual flash...');
          await simulateUploadAndEmitSuccess(socket, hexCode, fqbn);
        } catch (readErr) {
          socket.emit('build_stream', `[ERR] Artifact read error: ${readErr.message}`);
          socket.emit('build_error', { message: readErr.message });
        } finally {
          await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        }
      });
    } catch (fsErr) {
      socket.emit('build_stream', `[ERR] Workspace setup failed: ${fsErr.message}`);
      socket.emit('build_error', { message: fsErr.message });
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  socket.on('disconnect', () => {
    if (activeProcess) {
      activeProcess.kill('SIGTERM');
      activeProcess = null;
    }
  });
});

httpServer.listen(PORT, () => {
  console.log(`[GCAD] Compiler stream server listening on port ${PORT}`);
});
