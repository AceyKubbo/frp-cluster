import type { Request, Response } from 'express';

export type SseEventType = 'nodes' | 'batch' | 'alerts' | 'overview';

export class SseHub {
  private clients = new Set<Response>();
  private heartbeat: NodeJS.Timeout;

  constructor() {
    this.heartbeat = setInterval(() => {
      for (const res of this.clients) {
        try {
          res.write(': ping\n\n');
        } catch {
          this.clients.delete(res);
        }
      }
    }, 25000);
    this.heartbeat.unref?.();
  }

  addClient(res: Response, req?: Request): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    this.clients.add(res);

    const cleanup = () => {
      this.clients.delete(res);
    };
    res.on('close', cleanup);
    req?.on('close', cleanup);
  }

  broadcast(type: SseEventType | string): void {
    const payload = `data: ${JSON.stringify({ type, ts: new Date().toISOString() })}\n\n`;
    for (const res of this.clients) {
      try {
        res.write(payload);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  clientCount(): number {
    return this.clients.size;
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}
