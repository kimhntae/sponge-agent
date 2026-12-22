/**
 * 동기 계산의 걸린 시간을 단언할 때 쓴다(T-2145). 벽시계는 다른 프로세스를 기다리거나 잠든 시간까지 세므로
 * 이 프로세스가 쓴 CPU 시간(user+system)을 잰다. 기다린 시간(타임아웃·취소·자식 프로세스)을 보는 단언에는 쓰지 않는다 —
 * 멈춤은 CPU 를 쓰지 않아 통과한다.
 */
export function startCpuTimer(): () => number {
  const started = process.cpuUsage();
  return () => {
    const used = process.cpuUsage(started);
    return (used.user + used.system) / 1_000;
  };
}
