import type { CloudHostJump } from '../../../../src/shared/host-contracts';

/** 按 Worker 的连接顺序展开跳板机链：第 1 跳是公网入口，后续为内网跳板。 */
export function jumpChainHops(jump?: CloudHostJump): CloudHostJump[] {
  const hops: CloudHostJump[] = [];
  for (let hop = jump; hop; hop = hop.jump) hops.push(hop);
  return hops;
}
