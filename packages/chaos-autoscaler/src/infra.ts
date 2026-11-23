import Docker from 'dockerode';

/** Subconjunto de la API de Docker que usa el orquestador (inyectable para tests). */
export interface DockerPort {
  ping(): Promise<void>;
  listProjectContainers(projectLabel: string): Promise<ContainerSummary[]>;
  /** Nombres de los contenedores conectados a la red. */
  networkMembers(network: string): Promise<string[]>;
  connect(network: string, container: string, aliases: string[]): Promise<void>;
  disconnect(network: string, container: string): Promise<void>;
}

export interface ContainerState {
  exists: boolean;
  running: boolean;
  paused: boolean;
  status: string;
  health: string | null;
}

/** Plantilla para recrear un contenedor tal cual (RF-CHAOS-02). */
export interface ContainerTemplate {
  name: string;
  inspect: Docker.ContainerInspectInfo;
}

/** Operaciones destructivas y de reparación (runner de experimentos y self-heal). */
export interface DockerOps {
  kill(container: string): Promise<void>;
  stop(container: string): Promise<void>;
  start(container: string): Promise<void>;
  pause(container: string): Promise<void>;
  unpause(container: string): Promise<void>;
  remove(container: string): Promise<void>;
  /** NanoCpus; 0 = sin límite. */
  setCpus(container: string, nanoCpus: number): Promise<void>;
  state(container: string): Promise<ContainerState>;
  template(container: string): Promise<ContainerTemplate>;
  recreate(t: ContainerTemplate): Promise<void>;
}

export interface ContainerSummary {
  id: string;
  name: string;
  labels: Record<string, string>;
  state: string;
  status: string;
  /** red → aliases declarados en esa red. */
  networks: Record<string, string[]>;
  cpuNano: number | null;
}

/** Adaptador sobre dockerode (RF-CHAOS-01: SDK, nunca `child_process` + CLI). */
export class DockerodePort implements DockerPort, DockerOps {
  private readonly docker: Docker;

  constructor(
    socketPath: string,
    private readonly dataNetwork = 'skylock-net',
  ) {
    this.docker = new Docker({ socketPath });
  }

  async ping(): Promise<void> {
    await this.docker.ping();
  }

  async networkMembers(network: string): Promise<string[]> {
    const info = (await this.docker.getNetwork(network).inspect()) as { Containers?: Record<string, { Name: string }> };
    return Object.values(info.Containers ?? {}).map((c) => c.Name);
  }

  async connect(network: string, container: string, aliases: string[]): Promise<void> {
    await this.docker.getNetwork(network).connect({ Container: container, EndpointConfig: { Aliases: aliases } });
  }

  async disconnect(network: string, container: string): Promise<void> {
    await this.docker.getNetwork(network).disconnect({ Container: container, Force: true });
  }

  async listProjectContainers(projectLabel: string): Promise<ContainerSummary[]> {
    const list = await this.docker.listContainers({ all: true, filters: { label: [projectLabel] } });
    return Promise.all(
      list.map(async (c) => {
        // listContainers no trae los aliases ni el límite de CPU: se inspecciona cada uno.
        const info = await this.docker.getContainer(c.Id).inspect();
        const networks: Record<string, string[]> = {};
        for (const [net, cfg] of Object.entries(info.NetworkSettings.Networks ?? {})) {
          networks[net] = (cfg.Aliases ?? []).filter((a: string) => !info.Id.startsWith(a));
        }
        return {
          id: c.Id,
          name: (c.Names[0] ?? c.Id).replace(/^\//, ''),
          labels: c.Labels,
          state: c.State,
          status: info.State.Health?.Status ?? 'none',
          networks,
          cpuNano: info.HostConfig.NanoCpus ? info.HostConfig.NanoCpus : null,
        };
      }),
    );
  }

  private c(name: string): Docker.Container {
    return this.docker.getContainer(name);
  }

  async kill(container: string): Promise<void> {
    await this.c(container).kill();
  }

  async stop(container: string): Promise<void> {
    await this.c(container).stop({ t: 10 });
  }

  async start(container: string): Promise<void> {
    await this.c(container).start();
  }

  async pause(container: string): Promise<void> {
    await this.c(container).pause();
  }

  async unpause(container: string): Promise<void> {
    await this.c(container).unpause();
  }

  async remove(container: string): Promise<void> {
    await this.c(container).remove({ force: true });
  }

  async setCpus(container: string, nanoCpus: number): Promise<void> {
    // Hallazgo F7 (CH-07): `update({NanoCpus: 0})` NO quita el límite (Docker lo trata como "sin
    // cambio") y el rollback dejaba al nodo a 0.05 CPU en silencio. "Sin límite" se expresa como
    // todas las CPUs del host, y se verifica con inspect: si no se aplicó, el rollback falla (DIRTY).
    const target = nanoCpus > 0 ? nanoCpus : ((await this.docker.info()) as { NCPU: number }).NCPU * 1_000_000_000;
    await this.c(container).update({ NanoCpus: target });
    const applied = (await this.c(container).inspect()).HostConfig.NanoCpus ?? 0;
    if (applied !== target) throw new Error(`setCpus ${container}: expected NanoCpus=${target}, got ${applied}`);
  }

  async state(container: string): Promise<ContainerState> {
    try {
      const i = await this.c(container).inspect();
      return {
        exists: true,
        running: i.State.Running,
        paused: i.State.Paused,
        status: i.State.Status,
        health: i.State.Health?.Status ?? null,
      };
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) {
        return { exists: false, running: false, paused: false, status: 'missing', health: null };
      }
      throw err;
    }
  }

  async template(container: string): Promise<ContainerTemplate> {
    return { name: container, inspect: await this.c(container).inspect() };
  }

  /**
   * Recrea un contenedor desaparecido desde su plantilla: misma imagen, env, labels (incluidas las
   * de compose), volúmenes, puertos, healthcheck y red de datos con sus aliases. **Nunca** se
   * conecta a la red de alias: un nodo recreado no recupera un alias móvil (ADR-0007 §5).
   */
  async recreate(t: ContainerTemplate): Promise<void> {
    const i = t.inspect;
    const dataAliases = (i.NetworkSettings.Networks?.[this.dataNetwork]?.Aliases ?? []).filter(
      (a: string) => !i.Id.startsWith(a),
    );
    const created = await this.docker.createContainer({
      name: t.name,
      Image: i.Config.Image,
      Env: i.Config.Env,
      Labels: i.Config.Labels,
      Cmd: i.Config.Cmd,
      Entrypoint: i.Config.Entrypoint as string[] | undefined,
      WorkingDir: i.Config.WorkingDir,
      User: i.Config.User,
      ExposedPorts: i.Config.ExposedPorts,
      // @types/dockerode no declara Healthcheck en la respuesta de inspect, pero Docker lo devuelve.
      Healthcheck: (i.Config as { Healthcheck?: Docker.ContainerCreateOptions['Healthcheck'] }).Healthcheck,
      HostConfig: {
        Binds: i.HostConfig.Binds ?? undefined,
        Mounts: i.HostConfig.Mounts,
        PortBindings: i.HostConfig.PortBindings,
        RestartPolicy: i.HostConfig.RestartPolicy,
        Init: i.HostConfig.Init ?? undefined,
        ReadonlyRootfs: i.HostConfig.ReadonlyRootfs,
        Tmpfs: i.HostConfig.Tmpfs,
        SecurityOpt: i.HostConfig.SecurityOpt,
        GroupAdd: i.HostConfig.GroupAdd,
        NanoCpus: 0,
        NetworkMode: this.dataNetwork,
      },
      NetworkingConfig: { EndpointsConfig: { [this.dataNetwork]: { Aliases: dataAliases } } },
    });
    await created.start();
  }
}
