// Limita quantas tarefas pesadas rodam ao mesmo tempo. Usado para o ffmpeg: no máximo 1 conversão por vez
// no processo inteiro (somando todas as sessões), para o celular não travar nem esquentar.

export function createLimiter(max = 1) {
  const waiting = [];
  const stats = { active: 0, maxActive: 0, total: 0 };

  const next = () => {
    if (stats.active >= max || !waiting.length) return;
    const { fn, resolve, reject } = waiting.shift();
    stats.active++;
    stats.total++;
    stats.maxActive = Math.max(stats.maxActive, stats.active);
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        stats.active--;
        next();
      });
  };

  return {
    stats,
    get waiting() {
      return waiting.length;
    },
    /** Roda fn quando houver vaga. Devolve o resultado de fn. */
    run(fn) {
      return new Promise((resolve, reject) => {
        waiting.push({ fn, resolve, reject });
        next();
      });
    }
  };
}

/** A trava global do ffmpeg/ffprobe: 1 por vez. */
export const ffmpegLimiter = createLimiter(1);
